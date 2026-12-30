//! The exact hints of one column block per table, kept so that a small change to that block does not compute them
//! all again.
//!
//! A block's compile has two parts: its hints (per column, the column's polynomials dotted with the prepared query
//! polynomials: 2,048 words modulo q) and its packing, compiled whole from the hints. The hints are linear in the
//! cells, so the hints of new cells are the hints of old cells plus, for every changed cell at row r = g d + k, the
//! difference × X^k × query polynomial g in Z_q[X]/(X^d + 1): the polynomial rotated by k places, the part that
//! passes degree d with its sign changed. With q a power of two the words are exact.
//!
//! What is kept is a pair: the cells of a block as it was served, and the hints of exactly those cells. The cells are
//! held by their `Arc`, the one the served block holds, so they cannot change under the hints (a write to a shared
//! `Arc` copies it first) and they are no second copy while the block is served. A compile of that block on the CPU
//! compares its cells with the kept ones, column by column, and changes the hints of the columns that differ; a column
//! with more changed cells than [`CROSSOVER`] is computed whole instead, which gives the same words.
//!
//! The hints of a block compiled and not yet served (a compile put in place later, a prepared block) travel with
//! that block as a [`Candidate`], and replace the table's kept hints in the step that serves the block. A block that
//! is dropped, discarded or refused takes its candidate with it. A table keeps one block's hints, and one candidate
//! at a time counts as kept beside them ([`CANDIDATES`]): the compile of another block meanwhile still starts from
//! the kept hints when they are its block's, but its own are not kept. A block served without hints (compiled on a
//! device, or past that bound) drops the kept hints of its position, so the hints kept are always those of the
//! cells kept with them, and those cells are the served block's.
//!
//! Nothing of this reaches an answer, a mask, a stored block or a caller: with nothing kept, a block is compiled as
//! it always was.
use ipir_sp::native::NativePublicSetup;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// A column with more changed cells than this has its hint computed whole. Changing a hint in place costs the same
/// per changed cell at every table size and computing a column whole grows with the rows; on the two machines
/// measured (Apple M4 Max, Ryzen 7 7700X) the two meet at 64 to 128 changed cells a column for a 2,048-row table,
/// later for larger ones.
pub const CROSSOVER: usize = 32;

/// Candidates a table counts as kept at once, beside its kept hints: each is one block's hints (32 MiB).
pub const CANDIDATES: usize = 1;

/// The environment variable that turns the kept hints off for every table built after it is read (`off` or `0`).
pub const HINTS_ENV: &str = "UMBRADB_IPIR_SP_HINTS";

/// What a compile does with the hints its table keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeptHints {
    /// Computes every hint from the cells.
    Unused,
    /// Starts from the kept hints when they are its block's, and changes nothing the table keeps or counts: a state of an
    /// earlier height made again.
    Read,
    /// Starts from them too, and its own hints go with the block as its [`Candidate`], when there is a place for one.
    Followed,
}

/// A block's hints: 2,048 columns of 2,048 words.
pub(crate) type Columns = Vec<Vec<u64>>;

struct Kept {
    index: usize,
    cells: Arc<Vec<u16>>,
    columns: Arc<Columns>,
}

/// What a table keeps of its blocks' hints, and what it counted.
pub(crate) struct HintCache {
    /// False for a setup whose hints cannot change in place (q not a power of two), for good.
    able: bool,
    on: AtomicBool,
    kept: Mutex<Option<Kept>>,
    candidates: Arc<AtomicUsize>,
    in_place: AtomicU64,
    whole: AtomicU64,
    recomputed: AtomicU64,
    not_kept: AtomicU64,
    dropped: AtomicU64,
}

/// The hints of a block compiled and not served yet. Dropping it gives its place back.
pub(crate) struct Candidate {
    columns: Columns,
    _place: Place,
}

struct Place(Arc<AtomicUsize>);

impl Drop for Place {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What a table keeps of its blocks' hints now, and what its compiles did with them since it was built.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HintsInfo {
    /// False when the table keeps no hints: turned off, or a setup whose hints cannot change in place.
    pub on: bool,
    /// The block whose hints are kept.
    pub block: Option<usize>,
    /// Bytes of the kept hints.
    pub bytes: usize,
    /// Hints of blocks compiled and not served yet that count as kept.
    pub candidates: usize,
    /// Compiles whose hints were changed in place from the kept ones.
    pub in_place: u64,
    /// Compiles on the CPU whose hints were all computed from the cells (nothing kept for the block, or turned off).
    pub whole: u64,
    /// Columns computed whole inside in-place compiles (more changed cells than [`CROSSOVER`]).
    pub recomputed_columns: u64,
    /// Compiles whose hints were not kept: another block's candidate held the place.
    pub not_kept: u64,
    /// Times the kept hints were dropped because their block was served from other cells without hints.
    pub dropped: u64,
}

impl HintCache {
    pub(crate) fn new(setup: &NativePublicSetup) -> Self {
        let p = setup.profile();
        let (d, q) = (p.packing().d(), p.packing().q());
        let off = std::env::var(HINTS_ENV).is_ok_and(|v| matches!(v.trim(), "off" | "0"));
        let able = q.is_power_of_two() && p.rows().is_multiple_of(d);
        Self {
            able,
            on: AtomicBool::new(able && !off),
            kept: Mutex::new(None),
            candidates: Arc::new(AtomicUsize::new(0)),
            in_place: AtomicU64::new(0),
            whole: AtomicU64::new(0),
            recomputed: AtomicU64::new(0),
            not_kept: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Kept>> {
        self.kept
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn on(&self) -> bool {
        self.on.load(Ordering::SeqCst)
    }

    /// Keeps hints or not from now on. Turned off, the kept hints are dropped and every compile computes its hints
    /// from the cells, as before there were any. A setup whose hints cannot change in place stays off.
    pub(crate) fn set(&self, on: bool) {
        self.on.store(on && self.able, Ordering::SeqCst);
        if !on {
            *self.lock() = None;
        }
    }

    /// The cells and hints kept for block `index`, if any.
    pub(crate) fn base(&self, index: usize) -> Option<(Arc<Vec<u16>>, Arc<Columns>)> {
        if !self.on() {
            return None;
        }
        self.lock()
            .as_ref()
            .filter(|kept| kept.index == index)
            .map(|kept| (kept.cells.clone(), kept.columns.clone()))
    }

    /// `columns`, the hints of a block just compiled, as a candidate, when a place is free.
    pub(crate) fn candidate(&self, columns: Columns) -> Option<Candidate> {
        if !self.on() {
            return None;
        }
        let taken = self
            .candidates
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |held| {
                (held < CANDIDATES).then_some(held + 1)
            });
        if taken.is_err() {
            self.not_kept.fetch_add(1, Ordering::Relaxed);
            return None;
        }
        Some(Candidate {
            columns,
            _place: Place(self.candidates.clone()),
        })
    }

    /// Block `index` is served from `cells` now: its candidate's hints become the kept ones (in place of whatever
    /// was kept); without a candidate, hints kept for that block from other cells are dropped. Called in the step
    /// that serves the block, under the table's lock.
    pub(crate) fn served(&self, index: usize, cells: &Arc<Vec<u16>>, candidate: Option<Candidate>) {
        let mut kept = self.lock();
        match candidate.filter(|_| self.on()) {
            Some(candidate) => {
                *kept = Some(Kept {
                    index,
                    cells: cells.clone(),
                    columns: Arc::new(candidate.columns),
                });
            }
            None => {
                if kept
                    .as_ref()
                    .is_some_and(|k| k.index == index && !Arc::ptr_eq(&k.cells, cells))
                {
                    *kept = None;
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }

    pub(crate) fn count(&self, in_place: bool, recomputed: usize) {
        if in_place {
            self.in_place.fetch_add(1, Ordering::Relaxed);
            self.recomputed
                .fetch_add(recomputed as u64, Ordering::Relaxed);
        } else {
            self.whole.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub(crate) fn info(&self) -> HintsInfo {
        let kept = self.lock();
        HintsInfo {
            on: self.on(),
            block: kept.as_ref().map(|k| k.index),
            bytes: kept
                .as_ref()
                .map_or(0, |k| k.columns.iter().map(|c| c.len() * 8).sum()),
            candidates: self.candidates.load(Ordering::SeqCst),
            in_place: self.in_place.load(Ordering::Relaxed),
            whole: self.whole.load(Ordering::Relaxed),
            recomputed_columns: self.recomputed.load(Ordering::Relaxed),
            not_kept: self.not_kept.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
        }
    }

    /// A copy of the hints kept for block `index`. For tests.
    pub(crate) fn kept_columns(&self, index: usize) -> Option<Columns> {
        self.lock()
            .as_ref()
            .filter(|kept| kept.index == index)
            .map(|kept| kept.columns.as_ref().clone())
    }
}

/// One column's hint brought from `old` to `new` (the column's cells before and after) in place, or `None` when
/// more than [`CROSSOVER`] cells changed and the caller computes it whole. `polys`: the setup's query polynomials;
/// `mask`: q − 1, for q a power of two.
pub(crate) fn change_column(
    hint: &mut [u64],
    old: &[u16],
    new: &[u16],
    polys: &[Vec<u64>],
    mask: u64,
) -> Option<()> {
    let d = hint.len();
    if old.iter().zip(new).filter(|(a, b)| a != b).count() > CROSSOVER {
        return None;
    }
    for (row, (&a, &b)) in old.iter().zip(new).enumerate() {
        if a == b {
            continue;
        }
        let (poly, k) = (&polys[row / d], row % d);
        let delta = u64::from(b).wrapping_sub(u64::from(a));
        let (wrapped, straight) = hint.split_at_mut(k);
        for (v, &y) in wrapped.iter_mut().zip(&poly[d - k..]) {
            *v = v.wrapping_sub(y.wrapping_mul(delta)) & mask;
        }
        for (v, &y) in straight.iter_mut().zip(&poly[..d - k]) {
            *v = v.wrapping_add(y.wrapping_mul(delta)) & mask;
        }
    }
    Some(())
}
