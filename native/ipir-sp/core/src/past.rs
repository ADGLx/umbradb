//! Answers at earlier heights. A serve hands back the compiled blocks it replaced ([`crate::ServedSet::previous`]); a
//! [`PastBlock`] keeps one of them for the answers at the heights it served: its masks always, and its compiled state
//! while the caller wants it in memory. Its cells are not kept: they are the current ones, the cells written since taken
//! back. [`crate::Table::take_past`] takes what an answer needs, and [`crate::Table::respond_past`] answers a call as the
//! table was before the cells written since: the first pass over the current cells of the blocks served then, those
//! cells taken back, each block that changed packed with its state of then and the others with the current one.
//!
//! A state let go ([`PastBlock::let_go`]) is made again by the first answer that needs it, from those cells: compiled on
//! one thread, not one of rayon's pools' and at the build pool's lower priority, on the CPU whatever backend the table is
//! placed on, and checked against the masks kept. The answers that need it meanwhile share the work, and the state made
//! stays in memory until the caller lets it go again.
//!
//! At most [`places`] calls make states at a time in the process, one for each processor and never more than
//! [`MOST_PLACES`]: each state being made takes about 120 MB until it is done, and slows the compiles of a new height's
//! blocks. A call that finds every place taken is refused ([`crate::ErrorKind::PastBusy`]); none waits for a place. A
//! call makes the states it misses one after another in its one place, so a call alone is never refused.
//!
//! This crate knows nothing of heights or windows: the caller says which blocks were served, which replaced block stands
//! for each block that changed, and which cells were written since and their values then.

use crate::request::CheckedRequest;
use crate::table::{ServedBlock, Snapshot};
use crate::{priority, Error};
use reinspiring::native::NativePreprocessed;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// A column block a serve replaced, kept for answers at the heights it served: its masks, and its compiled state until
/// [`PastBlock::let_go`]; the next answer that needs the state makes it again and leaves it here.
pub struct PastBlock {
    table: u64,
    index: usize,
    rows: usize,
    masks: Arc<Vec<u8>>,
    kept: Mutex<Kept>,
}

#[derive(Default)]
struct Kept {
    state: Option<Arc<NativePreprocessed>>,
    /// The state being made again, which the answers that need it join.
    making: Option<Arc<Making>>,
    /// Times it was made again, and how long that took.
    made: usize,
    made_in: Duration,
    /// Times its making failed.
    failed: usize,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The most calls that make states at a time, whatever the processors.
pub const MOST_PLACES: usize = 4;

/// The name of the threads that make states.
pub const PAST_THREAD: &str = "ipir-sp-past";

/// How many calls make states at a time on `processors` processors: one for each, at least one, at most [`MOST_PLACES`].
pub fn places_for(processors: usize) -> usize {
    processors.clamp(1, MOST_PLACES)
}

/// Set by [`set_places`], in tests; 0 otherwise.
static PLACES: AtomicUsize = AtomicUsize::new(0);

/// How many calls make states at a time in this process: [`places_for`] the processors the system gives it.
pub fn places() -> usize {
    static SYSTEM: OnceLock<usize> = OnceLock::new();
    match PLACES.load(Ordering::SeqCst) {
        0 => *SYSTEM.get_or_init(|| {
            places_for(std::thread::available_parallelism().map_or(1, |cores| cores.get()))
        }),
        set => set,
    }
}

/// For tests only: sets how many calls make states at a time in this process, for the calls made after it.
#[doc(hidden)]
pub fn set_places(places: usize) {
    PLACES.store(places.max(1), Ordering::SeqCst);
}

/// Set by [`before_making`].
static BEFORE_MAKING: OnceLock<fn()> = OnceLock::new();

/// For tests only: `hook` runs before each state is made, on the thread that compiles it. The first one given stays.
#[doc(hidden)]
pub fn before_making(hook: fn()) {
    let _ = BEFORE_MAKING.set(hook);
}

static TAKEN: AtomicUsize = AtomicUsize::new(0);

/// Calls making states now.
pub fn places_taken() -> usize {
    TAKEN.load(Ordering::SeqCst)
}

/// One call's place among those that make states, given back when it is dropped.
struct Place;

impl Place {
    /// A place, or a refusal (`PastBusy`) when [`places`] calls make states now.
    fn take() -> Result<Self, Error> {
        let most = places();
        TAKEN
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < most).then_some(n + 1)
            })
            .map(|_| Self)
            .map_err(|_| busy())
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        TAKEN.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Starts the thread that makes one call's states, and gives it to `work` with a rayon pool of one thread of its own:
/// what a compile runs in parallel elsewhere runs on that thread alone, and no thread that answers takes it up. `work`
/// itself runs on a thread of no pool, so what it spawns goes to rayon's global pool. Fails, `work` dropped, when a
/// thread cannot be started.
fn on_its_thread(work: impl FnOnce(&rayon::ThreadPool) + Send + 'static) -> Result<(), Error> {
    let failed = |e: String| {
        Error::failed(format!(
            "the thread that makes the states of earlier heights could not be started: {e}"
        ))
    };
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(1)
        .thread_name(|_| PAST_THREAD.to_string())
        // A refusal leaves the thread at the priority it was started with.
        .start_handler(|_| drop(priority::lower_current_thread()))
        .build()
        .map_err(|e| failed(e.to_string()))?;
    std::thread::Builder::new()
        .name(format!("{PAST_THREAD}-call"))
        .spawn(move || work(&pool))
        .map(drop)
        .map_err(|e| failed(e.to_string()))
}

fn busy() -> Error {
    Error::past_busy(format!(
        "{} calls make the states of earlier heights again now, the most at a time: call again shortly, or at the \
         latest height (nothing was answered)",
        places()
    ))
}

/// One state being made again, shared by every answer that needs it meanwhile.
struct Making {
    progress: Mutex<Progress>,
    ended: Condvar,
}

#[derive(Default)]
struct Progress {
    /// What the work gave, once it ended.
    outcome: Option<Result<Arc<NativePreprocessed>, Error>>,
    /// Run when it ends, on its thread.
    then: Vec<Box<dyn FnOnce() + Send>>,
}

impl Making {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            progress: Mutex::default(),
            ended: Condvar::new(),
        })
    }

    fn end(&self, outcome: Result<Arc<NativePreprocessed>, Error>) {
        let then = {
            let mut progress = lock(&self.progress);
            progress.outcome = Some(outcome);
            std::mem::take(&mut progress.then)
        };
        self.ended.notify_all();
        for run in then {
            run();
        }
    }

    /// Runs `then` when the work has ended: now, or on its thread.
    fn after(&self, then: Box<dyn FnOnce() + Send>) {
        let mut progress = lock(&self.progress);
        if progress.outcome.is_none() {
            progress.then.push(then);
            return;
        }
        drop(progress);
        then();
    }

    /// What the work gave, waited for.
    fn outcome(&self) -> Result<Arc<NativePreprocessed>, Error> {
        let mut progress = lock(&self.progress);
        loop {
            if let Some(outcome) = &progress.outcome {
                return outcome.clone();
            }
            progress = self
                .ended
                .wait(progress)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

/// What a [`PastBlock`] holds now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PastInfo {
    /// The number of the table it was served by.
    pub table: u64,
    /// The block's index in its table.
    pub index: usize,
    pub rows: usize,
    /// Its compiled state is in memory.
    pub loaded: bool,
    /// Its compiled state is being made again now.
    pub making: bool,
    /// Bytes of its compiled state, while it is in memory.
    pub bytes: usize,
    /// Times its state was made again: once after each [`PastBlock::let_go`] while it is answered, however many answers
    /// need it at once.
    pub made: usize,
    /// How long that took, all of them together.
    pub made_in: Duration,
    /// Times making it failed: nothing was kept, and the answers that waited failed.
    pub failed: usize,
}

impl PastBlock {
    pub(crate) fn new(table: u64, block: &ServedBlock) -> Self {
        Self {
            table,
            index: block.index(),
            rows: block.rows(),
            masks: Arc::new(block.masks().to_vec()),
            kept: Mutex::new(Kept {
                state: Some(block.shared_state()),
                ..Kept::default()
            }),
        }
    }

    /// The block's index in its table.
    pub fn index(&self) -> usize {
        self.index
    }

    /// The number of the table that served it.
    pub fn table(&self) -> u64 {
        self.table
    }

    pub(crate) fn rows(&self) -> usize {
        self.rows
    }

    /// Its published masks, as they were served ([`crate::BLOCK_MASKS_BYTES`], no header).
    pub fn masks(&self) -> &[u8] {
        &self.masks
    }

    /// Its compiled state, while it is in memory.
    pub fn state(&self) -> Option<Arc<NativePreprocessed>> {
        lock(&self.kept).state.clone()
    }

    pub fn info(&self) -> PastInfo {
        let kept = lock(&self.kept);
        PastInfo {
            table: self.table,
            index: self.index,
            rows: self.rows,
            loaded: kept.state.is_some(),
            making: kept.making.is_some(),
            bytes: kept.state.as_ref().map_or(0, |s| s.coefficient_bytes()),
            made: kept.made,
            made_in: kept.made_in,
            failed: kept.failed,
        }
    }

    /// Lets the block's state go from memory: the next answer that needs it makes it again. Returns whether it was there.
    /// An answer that took the state keeps it until it ends, and a state being made now is kept when it is done.
    pub fn let_go(&self) -> bool {
        lock(&self.kept).state.take().is_some()
    }

    /// Ends `making` with `outcome`: the state made stays in this block, for the answers after it.
    fn made(
        &self,
        making: &Making,
        outcome: Result<Arc<NativePreprocessed>, Error>,
        took: Duration,
        place: Option<Place>,
    ) {
        {
            let mut kept = lock(&self.kept);
            kept.making = None;
            match &outcome {
                Ok(state) => {
                    kept.state = Some(state.clone());
                    kept.made += 1;
                    kept.made_in += took;
                }
                Err(_) => kept.failed += 1,
            }
        }
        // Given back before any answer goes on, so that the call after an answer finds it free.
        drop(place);
        making.end(outcome);
    }
}

/// A cell written since the height answered for, with its value then: zero for a cell of a record appended since, the
/// earlier value for one changed in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CellBefore {
    pub row: u32,
    pub col: u32,
    pub before: u16,
}

/// What an answer at an earlier height answers with, beside the call, taken by [`crate::Table::take_past`]: the table's
/// served blocks of that moment, the replaced blocks with the states then in memory, and the cells written since.
pub struct PastCall {
    pub(crate) snapshot: Snapshot,
    /// The column blocks answered: those the table served at the height answered for.
    pub(crate) blocks: usize,
    states: Vec<(Arc<PastBlock>, Option<Arc<NativePreprocessed>>)>,
    pub(crate) changes: Vec<CellBefore>,
}

/// Makes a block again as it was at the height answered for, from the table's served blocks now, its index and the cells
/// written since.
pub(crate) type Make =
    Box<dyn Fn(&Snapshot, usize, &[CellBefore]) -> Result<ServedBlock, Error> + Send + Sync>;

impl PastCall {
    pub(crate) fn new(
        snapshot: Snapshot,
        blocks: usize,
        past: &[Arc<PastBlock>],
        changes: Vec<CellBefore>,
    ) -> Self {
        Self {
            snapshot,
            blocks,
            states: past
                .iter()
                .map(|block| (block.clone(), block.state()))
                .collect(),
            changes,
        }
    }

    /// The replaced blocks given.
    pub(crate) fn replaced(&self) -> impl Iterator<Item = &PastBlock> {
        self.states.iter().map(|(block, _)| block.as_ref())
    }

    /// Joins the making of each state missing, and starts it with `make` for those nobody makes: one after another, in one
    /// place. Refused (`PastBusy`), with nothing started, when one must be started and every place is taken. `requests`
    /// are the call's, checked.
    pub(crate) fn start(
        self,
        make: Make,
        requests: Vec<CheckedRequest>,
    ) -> Result<PastStarted, Error> {
        let mut place = None;
        let mut missing: Vec<(Arc<PastBlock>, Arc<Making>)> = Vec::new();
        let mut states = Vec::with_capacity(self.states.len());
        for (block, state) in self.states {
            let source = match state {
                Some(state) => Source::Loaded(state),
                None => {
                    let mut kept = lock(&block.kept);
                    if let Some(state) = &kept.state {
                        Source::Loaded(state.clone())
                    } else if let Some(making) = &kept.making {
                        Source::Making(making.clone())
                    } else {
                        if place.is_none() {
                            // At the first state missing: none was started for this call.
                            place = Some(Place::take()?);
                        }
                        let making = Making::new();
                        kept.making = Some(making.clone());
                        missing.push((block.clone(), making.clone()));
                        Source::Making(making)
                    }
                }
            };
            states.push((block.index, source));
        }
        if let Some(place) = place {
            make_again(
                place,
                missing,
                self.snapshot.clone(),
                self.changes.clone(),
                make,
            );
        }
        let waits = (states.iter()).any(|(_, source)| matches!(source, Source::Making(_)));
        Ok(PastStarted {
            snapshot: self.snapshot,
            blocks: self.blocks,
            states,
            changes: self.changes,
            requests: (!waits).then_some(requests),
        })
    }
}

/// An answer at an earlier height whose call was accepted ([`crate::Table::start_past`]): its states in memory, or being
/// made again.
pub struct PastStarted {
    pub(crate) snapshot: Snapshot,
    pub(crate) blocks: usize,
    states: Vec<(usize, Source)>,
    pub(crate) changes: Vec<CellBefore>,
    /// The call's requests, checked. A call that waits for a state does not keep them, which take several times the
    /// call's own bytes: they are checked again when it is answered.
    pub(crate) requests: Option<Vec<CheckedRequest>>,
}

enum Source {
    Loaded(Arc<NativePreprocessed>),
    Making(Arc<Making>),
}

impl PastStarted {
    /// Gives the answer to `then` once none of its states is being made: now, on this thread, or on a thread of no pool
    /// that made the last one. So no thread waits for that work, and [`crate::Table::answer_past`] starts with every
    /// state in memory, or with the failure of its making.
    pub fn when_made(self, then: impl FnOnce(Self) + Send + 'static) {
        let making: Vec<Arc<Making>> = self
            .states
            .iter()
            .filter_map(|(_, source)| match source {
                Source::Making(making) => Some(making.clone()),
                Source::Loaded(_) => None,
            })
            .collect();
        // One more than the states, taken off below: `then` runs once, after every one is asked.
        let left = Arc::new(AtomicUsize::new(making.len() + 1));
        let go = Arc::new(Mutex::new(Some(move || then(self))));
        let step = move || {
            if left.fetch_sub(1, Ordering::AcqRel) == 1 {
                let go = lock(&go).take();
                if let Some(go) = go {
                    go();
                }
            }
        };
        for making in &making {
            making.after(Box::new(step.clone()));
        }
        step();
    }

    /// The states by block, those being made waited for; one that could not be made fails the call.
    pub(crate) fn hold(&self) -> Result<Vec<Option<Arc<NativePreprocessed>>>, Error> {
        let mut held = vec![None; self.blocks];
        for (index, source) in &self.states {
            held[*index] = Some(match source {
                Source::Loaded(state) => state.clone(),
                Source::Making(making) => making.outcome()?,
            });
        }
        Ok(held)
    }
}

/// Makes `missing` one after another on a thread of their own, then gives the place back.
fn make_again(
    place: Place,
    missing: Vec<(Arc<PastBlock>, Arc<Making>)>,
    snapshot: Snapshot,
    changes: Vec<CellBefore>,
    make: Make,
) {
    // Taken by the thread, or by this function when the thread could not be started.
    let work = Arc::new(Mutex::new(Some((place, missing))));
    let theirs = work.clone();
    let run = move |pool: &rayon::ThreadPool| {
        let Some((place, missing)) = lock(&theirs).take() else {
            return;
        };
        let mut place = Some(place);
        let last = missing.len() - 1;
        for (i, (block, making)) in missing.into_iter().enumerate() {
            let started = Instant::now();
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                let again = pool.install(|| {
                    if let Some(hook) = BEFORE_MAKING.get() {
                        hook();
                    }
                    make(&snapshot, block.index, &changes)
                })?;
                if again.masks() != block.masks() {
                    return Err(Error::failed(format!(
                        "block {}'s state was made again with other masks than it was served with: it is not used",
                        block.index
                    )));
                }
                Ok(again.shared_state())
            }))
            .unwrap_or_else(|_| {
                Err(Error::failed(format!(
                    "making block {}'s state again panicked",
                    block.index
                )))
            });
            let place = (i == last).then(|| place.take()).flatten();
            block.made(&making, outcome, started.elapsed(), place);
        }
    };
    if let Err(error) = on_its_thread(run) {
        if let Some((place, missing)) = lock(&work).take() {
            drop(place);
            for (block, making) in missing {
                block.made(&making, Err(error.clone()), Duration::ZERO, None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_makes_one_state_for_each_processor_and_never_more_than_four() {
        let given = [0, 1, 2, 3, 4, 16, 128];
        assert_eq!(given.map(places_for), [1, 1, 2, 3, 4, 4, 4]);
    }
}
