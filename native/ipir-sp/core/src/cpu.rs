//! The CPU's answer to a call in one pass over the table: the design of the device backends' answer (`device/call.rs`)
//! without a device, taken from the NVIDIA benchmark's Rayon fetch. [`crate::CpuBackend::answer_each`] reads the whole
//! table from memory once for every request; here a call reads it once.
//!
//! Every coefficient of an answer is, modulo q, the sum of two dot products: a column of cells with the request's
//! query (the first pass), and a row of the column block's compiled matrix with the request's key (the packing). The
//! table is cut into tiles: [`BAND`] columns by [`SEGMENT`] rows of cells, then [`BAND`] rows of a compiled matrix. A
//! tile's values stay in the CPU's cache while they are multiplied by each request of the call in turn. Tiles are
//! rayon tasks on the current pool: a call uses every thread of it, and calls made at once share it.
//!
//! The arithmetic. q is a power of two no larger than 2^64, so sums wrap in 64 bits and are masked once. A request's
//! word w = lo + 2^32 hi is kept as two 32-bit halves, and a product with a 32-bit factor v is two accumulators,
//!
//! ```text
//! a += v * lo      (32 x 32 -> 64 bits)
//! b += v * hi      (32 bits: b has weight 2^32, so only its low 32 bits reach a sum modulo 2^64)
//! ```
//!
//! which the compiler turns into SIMD multiplies on NEON, AVX2 and AVX-512 (a 64 x 64 multiply has no SIMD form on the
//! first two). A signed matrix entry h is read as the unsigned h + 2^31 (its sign bit flipped) and 2^31 times the sum
//! of the request's words is taken off afterwards, so both passes run the same loop.
//!
//! A block's compiled matrix is read where upstream keeps it, with no copy, when the host keeps it as 32-bit words
//! (patch 0008's `NativeMatrix::narrow_words`). On a host that bit-packs it (x86-64 with AVX-512 VBMI) each tile is
//! unpacked into a small buffer of the thread's (`NativeMatrix::unpack_rows`) and multiplied from there, so the table
//! holds no second copy of a matrix. On a Ryzen 7 7700X that is as fast as upstream's packing for a call of 1 and
//! faster from 2 requests on (2026-12-14: 11.0 against 14.7 ms for a call of 2 at 4,096 × 12,288, 37 against 98 ms
//! for a call of 32). A block whose matrix is neither (64-bit entries, a one-mask block) keeps upstream's packing, one
//! request after another.
//!
//! The answers are those of [`crate::CpuBackend::answer_each`], word for word (`tests/cpu_one_pass.rs`).

use crate::backend::AnswerFailure;
use crate::{CheckedRequest, ServedBlock, TableView};
use rayon::prelude::*;
use std::sync::Arc;

/// Columns of cells, and rows of a compiled matrix, in a tile.
const BAND: usize = 16;
/// Rows of cells in a tile. A tile of a compiled matrix takes its rows whole.
const SEGMENT: usize = 2048;

/// A cell or a compiled matrix entry as an unsigned 32-bit factor. A signed entry h is read as h + 2^31, so the kernel
/// has no signed case: `Σ (h + 2^31) · w = Σ h · w + 2^31 · Σ w`, and the last term, the same for every entry of a
/// tile, is taken off once a request ([`Words::bias`]).
trait Element: Copy + Sync {
    const BIASED: bool;
    fn factor(self) -> u32;
}

impl Element for u16 {
    const BIASED: bool = false;
    #[inline(always)]
    fn factor(self) -> u32 {
        self as u32
    }
}

impl Element for i32 {
    const BIASED: bool = true;
    #[inline(always)]
    fn factor(self) -> u32 {
        self as u32 ^ 0x8000_0000
    }
}

/// The words of a call's requests, split for the kernel: word `i` of request `g` is
/// `lo[g * per + i] + 2^32 * hi[g * per + i]`.
struct Words {
    lo: Vec<u32>,
    hi: Vec<u32>,
    per: usize,
    count: usize,
}

impl Words {
    /// One request's `per` words after another. Fails when a request has another count of words.
    fn of<'a>(each: impl Iterator<Item = &'a [u64]>, per: usize) -> Result<Self, AnswerFailure> {
        let (mut lo, mut hi, mut count) = (Vec::new(), Vec::new(), 0);
        for words in each {
            if words.len() != per {
                return Err(AnswerFailure(format!(
                    "a request of {} words where the table takes {per}",
                    words.len()
                )));
            }
            lo.extend(words.iter().map(|&w| w as u32));
            hi.extend(words.iter().map(|&w| (w >> 32) as u32));
            count += 1;
        }
        Ok(Words { lo, hi, per, count })
    }

    /// `[segment][request]`: 2^31 times the sum of the request's words in the segment, modulo 2^64.
    fn bias(&self, segment: usize) -> Vec<u64> {
        let mut out = Vec::with_capacity(self.per.div_ceil(segment) * self.count);
        for s0 in (0..self.per).step_by(segment) {
            let s1 = (s0 + segment).min(self.per);
            for g in 0..self.count {
                let at = g * self.per;
                let sum = (s0..s1).fold(0u64, |a, i| {
                    a.wrapping_add(self.lo[at + i] as u64 | (self.hi[at + i] as u64) << 32)
                });
                out.push(sum << 31);
            }
        }
        out
    }
}

/// `Σ_i v[i] · (lo[i] + 2^32 hi[i])` modulo 2^64. A plain loop: the compiler makes it SIMD for the instructions the
/// caller is compiled for.
#[inline(always)]
fn dot<E: Element>(v: &[E], lo: &[u32], hi: &[u32]) -> u64 {
    let n = v.len();
    let (lo, hi) = (&lo[..n], &hi[..n]);
    let (mut a, mut b) = (0u64, 0u32);
    for i in 0..n {
        let x = v[i].factor();
        a = a.wrapping_add(x as u64 * lo[i] as u64);
        b = b.wrapping_add(x.wrapping_mul(hi[i]));
    }
    a.wrapping_add((b as u64) << 32)
}

/// One tile: `sums[element][request] += Σ_i data[element][i] · w[request][i]`, the elements `w.per` values each, laid
/// end to end in `data` (columns of cells, or rows of a compiled matrix), `segment` values at a time: every element of
/// the tile by one request, then by the next, with the segment's values in the cache. `bias` is [`Words::bias`] of
/// the same segment for signed elements, and is not read for the others.
#[inline(always)]
fn tile<E: Element>(data: &[E], segment: usize, w: &Words, bias: &[u64], sums: &mut [u64]) {
    let (per, count) = (w.per, w.count);
    debug_assert!(data.len().is_multiple_of(per) && sums.len() == data.len() / per * count);
    for (s, s0) in (0..per).step_by(segment).enumerate() {
        let s1 = (s0 + segment).min(per);
        for g in 0..count {
            let lo = &w.lo[g * per + s0..g * per + s1];
            let hi = &w.hi[g * per + s0..g * per + s1];
            let off = if E::BIASED { bias[s * count + g] } else { 0 };
            for (values, sums) in data.chunks_exact(per).zip(sums.chunks_exact_mut(count)) {
                sums[g] = sums[g]
                    .wrapping_add(dot(&values[s0..s1], lo, hi))
                    .wrapping_sub(off);
            }
        }
    }
}

/// The SIMD instructions [`tile`] is compiled for, chosen once from what the CPU has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Simd {
    /// What the target always has: NEON on aarch64, SSE2 on x86-64.
    Baseline,
    #[cfg(target_arch = "x86_64")]
    Avx2,
    #[cfg(target_arch = "x86_64")]
    Avx512,
}

impl Simd {
    fn detect() -> Self {
        #[cfg(target_arch = "x86_64")]
        {
            static DETECTED: std::sync::OnceLock<Simd> = std::sync::OnceLock::new();
            *DETECTED.get_or_init(|| {
                if std::is_x86_feature_detected!("avx512f")
                    && std::is_x86_feature_detected!("avx512dq")
                    && std::is_x86_feature_detected!("avx512bw")
                    && std::is_x86_feature_detected!("avx512vl")
                {
                    Simd::Avx512
                } else if std::is_x86_feature_detected!("avx2") {
                    Simd::Avx2
                } else {
                    Simd::Baseline
                }
            })
        }
        #[cfg(not(target_arch = "x86_64"))]
        Simd::Baseline
    }
}

/// [`tile`] compiled for AVX2 and for AVX-512: the same loop, which the compiler vectorises wider. The crate's only
/// `unsafe` outside its system and device calls is the two calls into these, made after the CPU said it has the
/// instructions.
#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::{tile, Element, Simd, Words};

    #[target_feature(enable = "avx2")]
    fn tile_avx2<E: Element>(
        data: &[E],
        segment: usize,
        w: &Words,
        bias: &[u64],
        sums: &mut [u64],
    ) {
        tile(data, segment, w, bias, sums)
    }

    #[target_feature(enable = "avx512f,avx512dq,avx512bw,avx512vl")]
    fn tile_avx512<E: Element>(
        data: &[E],
        segment: usize,
        w: &Words,
        bias: &[u64],
        sums: &mut [u64],
    ) {
        tile(data, segment, w, bias, sums)
    }

    #[allow(unsafe_code)]
    pub(super) fn tile_on<E: Element>(
        simd: Simd,
        data: &[E],
        segment: usize,
        w: &Words,
        bias: &[u64],
        sums: &mut [u64],
    ) {
        match simd {
            // SAFETY: `Simd::detect` gives `Avx2` and `Avx512` only on a CPU that has those instructions.
            Simd::Avx2 => unsafe { tile_avx2(data, segment, w, bias, sums) },
            // SAFETY: as above.
            Simd::Avx512 => unsafe { tile_avx512(data, segment, w, bias, sums) },
            Simd::Baseline => tile(data, segment, w, bias, sums),
        }
    }
}

#[cfg(target_arch = "x86_64")]
use x86::tile_on;

#[cfg(not(target_arch = "x86_64"))]
#[inline(always)]
fn tile_on<E: Element>(
    _simd: Simd,
    data: &[E],
    segment: usize,
    w: &Words,
    bias: &[u64],
    sums: &mut [u64],
) {
    tile(data, segment, w, bias, sums)
}

/// One pass over one block: `sums[element][request] += Σ data[element] · w[request]` for the block's elements (`w.per`
/// values each), a tile of [`BAND`] elements a rayon task.
fn pass<E: Element>(
    simd: Simd,
    data: &[E],
    segment: usize,
    w: &Words,
    bias: &[u64],
    sums: &mut [u64],
) {
    sums.par_chunks_mut(BAND * w.count)
        .zip(data.par_chunks(BAND * w.per))
        .for_each(|(sums, data)| tile_on(simd, data, segment, w, bias, sums));
}

/// How a block's packing is computed.
#[doc(hidden)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Packing {
    /// What the host's storage of the compiled matrix gives: the 32-bit words in place; a bit-packed matrix unpacked
    /// a tile at a time; upstream's packing for a matrix that is neither.
    Auto,
    /// Every block's matrix read a tile at a time through `NativeMatrix::unpack_rows`, whatever the host keeps.
    Unpacked,
    /// Every block's packing left to upstream, one request after another.
    Each,
}

/// Every request of a call answered against `table`'s served blocks in one pass: for each request, in order, the
/// answer's coefficients modulo q. `None` when the table's modulus is not a power of two, which this arithmetic does
/// not cover.
pub(crate) fn answer(
    table: &TableView<'_>,
    requests: &[CheckedRequest],
    packing: Packing,
) -> Option<Result<Vec<Vec<u64>>, AnswerFailure>> {
    let q = table.setup().profile().packing().q();
    q.is_power_of_two()
        .then(|| one_pass(table, requests, q, packing))
}

fn one_pass(
    table: &TableView<'_>,
    requests: &[CheckedRequest],
    q: u64,
    packing: Packing,
) -> Result<Vec<Vec<u64>>, AnswerFailure> {
    let rows = table.rows();
    let blocks = table.blocks();
    let first = blocks
        .first()
        .ok_or_else(|| AnswerFailure("the table serves no column block".into()))?;
    let (d, count) = (first.width(), requests.len());
    if count == 0 {
        return Ok(Vec::new());
    }
    if !d.is_multiple_of(BAND) || blocks.iter().any(|b| b.rows() != rows || b.width() != d) {
        return Err(AnswerFailure(
            "the table's column blocks are not of one shape".into(),
        ));
    }
    // Upstream's check of each request's key against the table's packing setup, and the key as upstream packs with it.
    let prepared = requests
        .iter()
        .map(|request| first.preprocessed().prepare_keys(request.keys()))
        .collect::<Result<Vec<_>, _>>()?;
    let simd = Simd::detect();
    let mask = q - 1;

    // The first pass: `sums[column][request]`, each `Σ_row cell[row, column] · query[row]`, unmasked.
    let queries = Words::of(requests.iter().map(CheckedRequest::query), rows)?;
    let mut sums = vec![0u64; blocks.len() * d * count];
    sums.par_chunks_mut(d * count)
        .zip(blocks.par_iter())
        .for_each(|(sums, block)| {
            pass(simd, block.cells(), SEGMENT.min(rows), &queries, &[], sums)
        });

    // The packing, added to the first pass: each block's `H · key`.
    let keys = requests
        .iter()
        .map(|request| request.keys().kg_words())
        .collect::<Vec<_>>();
    let key_words = keys.first().map_or(0, Vec::len);
    let keys = Words::of(keys.iter().map(Vec::as_slice), key_words)?;
    let bias = keys.bias(key_words.max(1));
    sums.par_chunks_mut(d * count)
        .zip(blocks.par_iter())
        .try_for_each(|(sums, block)| -> Result<(), AnswerFailure> {
            let narrow = narrow_matrix(block, d, key_words).filter(|_| packing == Packing::Auto);
            let unpack = packing != Packing::Each;
            match narrow {
                Some(matrix) => pass(simd, matrix, key_words, &keys, &bias, sums),
                None if unpack && pass_unpacked(simd, block, &keys, &bias, sums) => {}
                None => pack_each(block, &prepared, mask, sums)?,
            }
            Ok(())
        })?;

    Ok((0..count)
        .into_par_iter()
        .map(|g| {
            sums.iter()
                .skip(g)
                .step_by(count)
                .map(|&s| s & mask)
                .collect()
        })
        .collect())
}

/// A two-mask block's compiled matrix as 32-bit words, `d` rows of `key_words` entries, when the host keeps it so.
fn narrow_matrix(block: &Arc<ServedBlock>, d: usize, key_words: usize) -> Option<&[i32]> {
    let pre = block.preprocessed();
    pre.other_mask()?;
    pre.matrix()
        .narrow_words()
        .filter(|words| key_words > 0 && words.len() == d * key_words)
}

/// The packing pass over a two-mask block whose compiled matrix the host does not keep as 32-bit words: each tile of
/// [`BAND`] rows unpacked into a buffer of the thread's (`NativeMatrix::unpack_rows`), then multiplied by every
/// request while it is in the cache. `false`, with `sums` untouched, when the matrix cannot be read so (a one-mask
/// block, a 64-bit matrix, another shape): the packing is then upstream's.
fn pass_unpacked(
    simd: Simd,
    block: &Arc<ServedBlock>,
    keys: &Words,
    bias: &[u64],
    sums: &mut [u64],
) -> bool {
    let pre = block.preprocessed();
    let (matrix, per, count) = (pre.matrix(), keys.per, keys.count);
    let rows = sums.len() / count;
    // One word read says whether the matrix has these rows of this width in a storage that unpacks.
    if pre.other_mask().is_none() || per == 0 || !matrix.unpack_rows(rows - 1, &mut vec![0; per]) {
        return false;
    }
    sums.par_chunks_mut(BAND * count).enumerate().for_each_init(
        || vec![0i32; BAND * per],
        |scratch, (i, sums)| {
            let scratch = &mut scratch[..sums.len() / count * per];
            let read = matrix.unpack_rows(i * BAND, scratch);
            debug_assert!(read);
            tile_on(simd, scratch, per, keys, bias, sums);
        },
    );
    true
}

/// A block's packing as upstream computes it, one request after another, for a block whose compiled matrix the host
/// does not keep as 32-bit words: `sums[column][request]` goes from the first pass to the coefficient.
fn pack_each(
    block: &Arc<ServedBlock>,
    prepared: &[reinspiring::native::PreparedNativeKeys],
    mask: u64,
    sums: &mut [u64],
) -> Result<(), AnswerFailure> {
    let count = prepared.len();
    let bodies = prepared
        .par_iter()
        .enumerate()
        .map(|(g, keys)| -> Result<Vec<u64>, AnswerFailure> {
            let first_pass = sums
                .iter()
                .skip(g)
                .step_by(count)
                .map(|&s| s & mask)
                .collect::<Vec<_>>();
            let pending = block.preprocessed().prepare_pack(keys)?;
            Ok(pending.finish_two_mask(&first_pass)?.rows().2.to_vec())
        })
        .collect::<Result<Vec<_>, _>>()?;
    for (g, body) in bodies.iter().enumerate() {
        for (sum, &coefficient) in sums.iter_mut().skip(g).step_by(count).zip(body) {
            *sum = coefficient;
        }
    }
    Ok(())
}
