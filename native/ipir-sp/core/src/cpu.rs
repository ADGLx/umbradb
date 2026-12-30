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
//! A block's compiled matrix is read where upstream keeps it, with no copy: as 32-bit words (patch 0008's
//! `NativeMatrix::narrow_words`), or, on a host that bit-packs it (x86-64 with AVX-512 VBMI), as the packed entries
//! (patch 0009's `NativeMatrix::packed_words`). Eight packed entries go into a register at a time and are multiplied
//! by the words of up to four requests (`packed_tile`), with nothing written in between. Unpacking a tile into a buffer
//! first, one entry at a time, is kept for the checks (`Packing::Unpacked`): its time does not depend on the number of
//! requests, and it was most of a small call on a host of few cores (2026-12-23, 4 threads of a cloud Xeon, 4,096 ×
//! 12,288: 14.1 ms in place against 52.4 for a call of 1, 264 to 272 against 340 for a call of 32). A block whose matrix
//! is neither (64-bit entries, a one-mask block) keeps upstream's packing, one request after another.
//!
//! The answers are those of [`crate::CpuBackend::answer_each`], word for word (`tests/cpu_one_pass.rs`).
//!
//! A call at an earlier height ([`crate::Table::respond_past`]) is the same pass ([`answer_blocks`]): each block that
//! changed since is packed with its state of then, and between the first pass and the packing the cells written since
//! are taken back, a multiply-add a cell and request.

use crate::backend::AnswerFailure;
use crate::{CellBefore, CheckedRequest, TableView};
use ipir_sp_client::profile::RING;
use rayon::prelude::*;
use reinspiring::native::NativePreprocessed;

/// Columns of cells, and rows of a compiled matrix, in a tile.
const BAND: usize = 16;
/// Rows of cells in a tile. A tile of a compiled matrix takes its rows whole.
const SEGMENT: usize = 2048;
/// Rows of a bit-packed compiled matrix in a tile: 108 KiB of 27-bit entries at 4,096 key words.
#[cfg(target_arch = "x86_64")]
const PACKED_ROWS: usize = 8;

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

/// [`tile`] compiled for AVX2 and for AVX-512: the same loop, which the compiler vectorises wider; and the tile of a
/// bit-packed matrix (`packed_tile`), written with AVX-512 VBMI's instructions. The crate's only `unsafe` outside its
/// system and device calls is here: the calls into these, made after the CPU said it has the instructions, and the
/// loads of whole vectors from slices whose lengths were checked.
#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::{tile, Element, Simd, Words, PACKED_ROWS};
    use std::arch::x86_64::*;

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

    /// Whether the CPU has the instructions of [`packed_tile`]: those upstream asks for before it bit-packs a matrix.
    pub(super) fn reads_packed() -> bool {
        std::is_x86_feature_detected!("avx512f")
            && std::is_x86_feature_detected!("avx512dq")
            && std::is_x86_feature_detected!("avx512bw")
            && std::is_x86_feature_detected!("avx512vbmi")
    }

    /// `ROWS` rows of entries of `BITS` bits, `stride` bytes a row, times the words of `REQUESTS` requests:
    /// `[row][request]`, modulo 2^64. Eight entries are `BITS` bytes: a byte shuffle brings each entry's (at most
    /// five) bytes into a 64-bit lane, and three shifts leave it there as a signed word, as upstream's
    /// `packed_rows_512` reads them.
    ///
    /// # Safety
    ///
    /// The CPU has the instructions; every request has the same count of words, a multiple of 8, and `stride` is
    /// `BITS` bytes for each 8 of them; `bytes` holds `ROWS` rows and 8 bytes more.
    #[allow(unsafe_code)]
    #[target_feature(enable = "avx512f,avx512dq,avx512bw,avx512vbmi")]
    unsafe fn packed_rows<const BITS: usize, const ROWS: usize, const REQUESTS: usize>(
        bytes: &[u8],
        stride: usize,
        words: [&[u64]; REQUESTS],
    ) -> [[u64; REQUESTS]; ROWS] {
        let mut indices = [0u8; 64];
        let mut shifts = [0i64; 8];
        for lane in 0..8 {
            shifts[lane] = (lane * BITS % 8) as i64;
            for byte in 0..5 {
                indices[lane * 8 + byte] = (lane * BITS / 8 + byte) as u8;
            }
        }
        // SAFETY: each array is one whole vector.
        let (indices, shifts) = unsafe {
            (
                _mm512_loadu_si512(indices.as_ptr().cast()),
                _mm512_loadu_si512(shifts.as_ptr().cast()),
            )
        };
        let mut sums = [[_mm512_setzero_si512(); REQUESTS]; ROWS];
        for i in 0..stride / BITS {
            // SAFETY: the caller's requests hold `stride / BITS` groups of 8 words each.
            let y: [__m512i; REQUESTS] = std::array::from_fn(|g| unsafe {
                _mm512_loadu_si512(words[g].as_ptr().add(i * 8).cast())
            });
            for (r, sums) in sums.iter_mut().enumerate() {
                // SAFETY: a group is `BITS` bytes, 27 or 28, and the load is of 32: past the last group of the last
                // row it reads at most 5 of the 8 bytes that follow the rows.
                let packed =
                    unsafe { _mm256_loadu_si256(bytes.as_ptr().add(r * stride + i * BITS).cast()) };
                let x = _mm512_permutexvar_epi8(indices, _mm512_castsi256_si512(packed));
                let x = _mm512_srlv_epi64(x, shifts);
                let x = if BITS == 27 {
                    _mm512_srai_epi64::<37>(_mm512_slli_epi64::<37>(x))
                } else {
                    _mm512_srai_epi64::<36>(_mm512_slli_epi64::<36>(x))
                };
                for (sum, &y) in sums.iter_mut().zip(&y) {
                    *sum = _mm512_add_epi64(*sum, _mm512_mullo_epi64(x, y));
                }
            }
        }
        sums.map(|row| row.map(|sum| _mm512_reduce_add_epi64(sum) as u64))
    }

    /// One tile of a bit-packed matrix: `sums[row][request] += Σ_i entry[row][i] · keys[request][i]` for
    /// [`PACKED_ROWS`] rows of entries of `BITS` bits, which `bytes` starts with. The requests are taken four at a
    /// time, then two, then one, so that a tile's sums and the requests' words stay in registers; the tile's entries
    /// stay in the cache from one group of requests to the next. Panics when the CPU has not the instructions
    /// ([`reads_packed`]) or a length does not fit.
    #[allow(unsafe_code)]
    pub(super) fn packed_tile<const BITS: usize>(
        bytes: &[u8],
        keys: &[Vec<u64>],
        sums: &mut [u64],
    ) {
        const HALF: usize = PACKED_ROWS / 2;
        let (per, count) = (keys[0].len(), keys.len());
        let stride = per / 8 * BITS;
        assert!(reads_packed() && (BITS == 27 || BITS == 28));
        assert!(per.is_multiple_of(8) && keys.iter().all(|words| words.len() == per));
        assert!(bytes.len() >= PACKED_ROWS * stride + 8 && sums.len() == PACKED_ROWS * count);
        let mut add = |first: usize, g: usize, rows: &[&[u64]]| {
            for (r, row) in rows.iter().enumerate() {
                for (sum, &more) in sums[(first + r) * count + g..].iter_mut().zip(*row) {
                    *sum = sum.wrapping_add(more);
                }
            }
        };
        let mut g = 0;
        while g + 4 <= count {
            let words = std::array::from_fn(|j| keys[g + j].as_slice());
            for first in [0, HALF] {
                // SAFETY: the assertions above.
                let rows = unsafe {
                    packed_rows::<BITS, HALF, 4>(&bytes[first * stride..], stride, words)
                };
                add(first, g, &rows.each_ref().map(|row| row.as_slice()));
            }
            g += 4;
        }
        if g + 2 <= count {
            let words = std::array::from_fn(|j| keys[g + j].as_slice());
            // SAFETY: the assertions above.
            let rows = unsafe { packed_rows::<BITS, PACKED_ROWS, 2>(bytes, stride, words) };
            add(0, g, &rows.each_ref().map(|row| row.as_slice()));
            g += 2;
        }
        if g < count {
            // SAFETY: the assertions above.
            let rows = unsafe { packed_rows::<BITS, PACKED_ROWS, 1>(bytes, stride, [&keys[g]]) };
            add(0, g, &rows.each_ref().map(|row| row.as_slice()));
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
    /// What the host's storage of the compiled matrix gives: the 32-bit words in place; the bit-packed entries in
    /// place; upstream's packing for a matrix that is neither.
    Auto,
    /// Every block's matrix read a tile at a time through `NativeMatrix::unpack_rows`, whatever the host keeps.
    Unpacked,
    /// Every block's packing left to upstream, one request after another.
    Each,
}

/// A column block as a call reads it.
pub(crate) struct Block<'a> {
    /// Its cells, column-major.
    pub(crate) cells: &'a [u16],
    /// The compiled state it is packed with: at an earlier height, the one the block had then.
    pub(crate) state: &'a NativePreprocessed,
}

/// Every request of a call answered against `table`'s served blocks in one pass: for each request, in order, the
/// answer's coefficients modulo q. `None` when the table's modulus is not a power of two, which this arithmetic does
/// not cover.
pub(crate) fn answer(
    table: &TableView<'_>,
    requests: &[CheckedRequest],
    packing: Packing,
) -> Option<Result<Vec<Vec<u64>>, AnswerFailure>> {
    let blocks = table
        .blocks()
        .iter()
        .map(|block| Block {
            cells: block.cells(),
            state: block.preprocessed(),
        })
        .collect::<Vec<_>>();
    let q = table.setup().profile().packing().q();
    answer_blocks(q, table.rows(), &blocks, &[], requests, packing)
}

/// [`answer`] over `blocks` of `rows` rows as they were before `changes`: cells of those blocks, each once, with its
/// value then.
pub(crate) fn answer_blocks(
    q: u64,
    rows: usize,
    blocks: &[Block<'_>],
    changes: &[CellBefore],
    requests: &[CheckedRequest],
    packing: Packing,
) -> Option<Result<Vec<Vec<u64>>, AnswerFailure>> {
    q.is_power_of_two()
        .then(|| one_pass(q, rows, blocks, changes, requests, packing))
}

fn one_pass(
    q: u64,
    rows: usize,
    blocks: &[Block<'_>],
    changes: &[CellBefore],
    requests: &[CheckedRequest],
    packing: Packing,
) -> Result<Vec<Vec<u64>>, AnswerFailure> {
    let first = blocks
        .first()
        .ok_or_else(|| AnswerFailure("the table serves no column block".into()))?;
    let (d, count) = (RING, requests.len());
    if count == 0 {
        return Ok(Vec::new());
    }
    if blocks.iter().any(|b| b.cells.len() != rows * d) {
        return Err(AnswerFailure(
            "the table's column blocks are not of one shape".into(),
        ));
    }
    // Upstream's check of each request's key against the table's packing setup, and the key as upstream packs with it.
    let prepared = requests
        .iter()
        .map(|request| first.state.prepare_keys(request.keys()))
        .collect::<Result<Vec<_>, _>>()?;
    let simd = Simd::detect();
    let mask = q - 1;

    // The first pass: `sums[column][request]`, each `Σ_row cell[row, column] · query[row]`, unmasked.
    let queries = Words::of(requests.iter().map(CheckedRequest::query), rows)?;
    let mut sums = vec![0u64; blocks.len() * d * count];
    sums.par_chunks_mut(d * count)
        .zip(blocks.par_iter())
        .for_each(|(sums, block)| pass(simd, block.cells, SEGMENT.min(rows), &queries, &[], sums));
    // The cells written since, taken back: `query[row] · (now − before)` off the cell's column, for each request.
    for change in changes {
        let (row, col) = (change.row as usize, change.col as usize);
        let now = blocks[col / d].cells[col % d * rows + row];
        let more = u64::from(now).wrapping_sub(u64::from(change.before));
        for (sum, request) in sums[col * count..].iter_mut().zip(requests) {
            *sum = sum.wrapping_sub(request.query()[row].wrapping_mul(more));
        }
    }

    // The packing, added to the first pass: each block's `H · key`.
    let keys = requests
        .iter()
        .map(|request| request.keys().kg_words())
        .collect::<Vec<_>>();
    let key_words = keys.first().map_or(0, Vec::len);
    let halves = Words::of(keys.iter().map(Vec::as_slice), key_words)?;
    let bias = halves.bias(key_words.max(1));
    sums.par_chunks_mut(d * count)
        .zip(blocks.par_iter())
        .try_for_each(|(sums, block)| -> Result<(), AnswerFailure> {
            let state = block.state;
            let narrow = narrow_matrix(state, d, key_words).filter(|_| packing == Packing::Auto);
            let unpack = packing != Packing::Each;
            match narrow {
                Some(matrix) => pass(simd, matrix, key_words, &halves, &bias, sums),
                None if packing == Packing::Auto && pass_packed(state, &keys, sums) => {}
                None if unpack && pass_unpacked(simd, state, &halves, &bias, sums) => {}
                None => pack_each(state, &prepared, mask, sums)?,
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
fn narrow_matrix(pre: &NativePreprocessed, d: usize, key_words: usize) -> Option<&[i32]> {
    pre.other_mask()?;
    pre.matrix()
        .narrow_words()
        .filter(|words| key_words > 0 && words.len() == d * key_words)
}

/// The packing pass over a two-mask block whose compiled matrix the host keeps bit-packed, on the packed entries where
/// they are: a tile of `PACKED_ROWS` rows a rayon task. `keys` are the requests' key words, whole. `false`, with
/// `sums` untouched, when the matrix cannot be read so (another storage or shape, a one-mask block): the packing is
/// then one of the others'.
#[cfg(target_arch = "x86_64")]
fn pass_packed(pre: &NativePreprocessed, keys: &[Vec<u64>], sums: &mut [u64]) -> bool {
    let Some((bits, bytes)) = pre.matrix().packed_words() else {
        return false;
    };
    let (per, count) = (keys[0].len(), keys.len());
    let (rows, stride) = (sums.len() / count, per / 8 * bits);
    let tile = match bits {
        27 => x86::packed_tile::<27>,
        28 => x86::packed_tile::<28>,
        _ => return false,
    };
    if pre.other_mask().is_none()
        || !x86::reads_packed()
        || per == 0
        || !per.is_multiple_of(8)
        || !rows.is_multiple_of(PACKED_ROWS)
        || bytes.len() != rows * stride + 8
    {
        return false;
    }
    sums.par_chunks_mut(PACKED_ROWS * count)
        .enumerate()
        .for_each(|(i, sums)| tile(&bytes[i * PACKED_ROWS * stride..], keys, sums));
    true
}

/// A host of another architecture keeps no bit-packed matrix.
#[cfg(not(target_arch = "x86_64"))]
fn pass_packed(_pre: &NativePreprocessed, _keys: &[Vec<u64>], _sums: &mut [u64]) -> bool {
    false
}

/// The packing pass over a two-mask block whose compiled matrix the host does not keep as 32-bit words: each tile of
/// [`BAND`] rows unpacked into a buffer of the thread's (`NativeMatrix::unpack_rows`), then multiplied by every
/// request while it is in the cache. `false`, with `sums` untouched, when the matrix cannot be read so (a one-mask
/// block, a 64-bit matrix, another shape): the packing is then upstream's.
fn pass_unpacked(
    simd: Simd,
    pre: &NativePreprocessed,
    keys: &Words,
    bias: &[u64],
    sums: &mut [u64],
) -> bool {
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
    pre: &NativePreprocessed,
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
            let pending = pre.prepare_pack(keys)?;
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

#[cfg(all(test, target_arch = "x86_64"))]
mod tests {
    use super::*;
    use reinspiring::{matrix::PackingMatrix, native_matrix::NativeMatrix};

    /// A tile of bit-packed entries times each request's words is the sum of the products, at both widths, at every
    /// tile of the matrix, for entries at both ends of their range and any words below q. Skipped on a CPU that does
    /// not bit-pack.
    #[test]
    fn a_packed_tile_gives_the_sums_of_the_products() {
        if !x86::reads_packed() {
            eprintln!("skipped: this CPU has no AVX-512 VBMI, and keeps no matrix bit-packed");
            return;
        }
        let (rows, per, q) = (3 * PACKED_ROWS, 72, 1u64 << 54);
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for bits in [27usize, 28] {
            let bound = 1i64 << (bits - 1);
            let entries = (0..rows * per)
                .map(|i| match i % 5 {
                    0 => -bound,
                    1 => bound - 1,
                    _ => (next() % (2 * bound as u64)) as i64 - bound,
                })
                .collect::<Vec<_>>();
            let mut compiled = PackingMatrix::zero(rows, per, q);
            for (word, &entry) in compiled.data.iter_mut().zip(&entries) {
                *word = entry as u64 & (q - 1);
            }
            let matrix = NativeMatrix::from_compiled(compiled).unwrap();
            let (width, bytes) = matrix.packed_words().expect("a bit-packed matrix");
            assert_eq!((width, bytes.len()), (bits, rows * per / 8 * bits + 8));
            for count in 1..=9 {
                let keys = (0..count)
                    .map(|g| {
                        (0..per)
                            .map(|i| {
                                if (g + i) % 7 == 0 {
                                    q - 1
                                } else {
                                    next() & (q - 1)
                                }
                            })
                            .collect::<Vec<_>>()
                    })
                    .collect::<Vec<_>>();
                for first in (0..rows).step_by(PACKED_ROWS) {
                    let before = (0..PACKED_ROWS * count).map(|_| next()).collect::<Vec<_>>();
                    let mut sums = before.clone();
                    let bytes = &bytes[first * per / 8 * bits..];
                    match bits {
                        27 => x86::packed_tile::<27>(bytes, &keys, &mut sums),
                        _ => x86::packed_tile::<28>(bytes, &keys, &mut sums),
                    }
                    for (at, (&sum, &before)) in sums.iter().zip(&before).enumerate() {
                        let (row, request) = (first + at / count, at % count);
                        let products = entries[row * per..(row + 1) * per]
                            .iter()
                            .zip(&keys[request])
                            .fold(before, |s, (&h, &w)| {
                                s.wrapping_add((h as u64).wrapping_mul(w))
                            });
                        assert_eq!(sum, products, "{bits} bits, {count} requests, row {row}");
                    }
                }
            }
        }
    }
}
