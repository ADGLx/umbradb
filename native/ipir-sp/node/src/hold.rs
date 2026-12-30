//! A hold point for tests: pool work passes it after what it took at its call and before it builds, compiles or
//! answers, so that a test can keep work in flight while the JavaScript thread does something else (`testHold`,
//! `testHolds`).
//! Outside tests every kind of work is `run`, and the point costs one atomic load.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};

/// A kind of pool work.
#[derive(Clone, Copy)]
pub enum Work {
    /// `respond`'s work.
    Answers = 0,
    /// `compileBlock`'s and `prepareBlock`'s work.
    BlockJobs = 1,
    /// `build`'s and `endBuild`'s work.
    Builds = 2,
    /// The probe of the answer backends.
    Probe = 3,
    /// The making of an earlier height's state.
    PastStates = 4,
}

/// What a kind of work does at its hold point.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Run,
    Hold,
    Panic,
}

impl Mode {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "run" => Some(Self::Run),
            "hold" => Some(Self::Hold),
            "panic" => Some(Self::Panic),
            _ => None,
        }
    }
}

struct Kind {
    mode: Mode,
    waiting: usize,
    done: u64,
}

const RUN: Kind = Kind {
    mode: Mode::Run,
    waiting: 0,
    done: 0,
};

static KINDS: Mutex<[Kind; 5]> = Mutex::new([RUN, RUN, RUN, RUN, RUN]);
static CHANGED: Condvar = Condvar::new();
/// Whether any kind is not `run`: the hold point's fast path.
static SET: AtomicBool = AtomicBool::new(false);

fn kinds() -> MutexGuard<'static, [Kind; 5]> {
    KINDS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Sets what `work` does at its hold point, and lets go of the work held there.
pub fn set(work: Work, mode: Mode) {
    let mut kinds = kinds();
    kinds[work as usize].mode = mode;
    SET.store(
        kinds.iter().any(|kind| kind.mode != Mode::Run),
        Ordering::SeqCst,
    );
    CHANGED.notify_all();
}

/// The hold point: waits while `work` is held, panics when it is set to.
pub fn point(work: Work) {
    if !SET.load(Ordering::SeqCst) {
        return;
    }
    let mut kinds = kinds();
    kinds[work as usize].waiting += 1;
    while kinds[work as usize].mode == Mode::Hold {
        kinds = CHANGED
            .wait(kinds)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    kinds[work as usize].waiting -= 1;
    if kinds[work as usize].mode == Mode::Panic {
        drop(kinds);
        panic!("pool work made to panic, for a test");
    }
}

/// Whether any kind of work is held or made to panic: false outside tests.
pub fn any() -> bool {
    SET.load(Ordering::SeqCst)
}

/// Counts one piece of `work` ended on the pool.
pub fn done(work: Work) {
    kinds()[work as usize].done += 1;
}

/// The pieces of `work` waiting at the hold point, and those ended.
pub fn counts(work: Work) -> (usize, u64) {
    let kinds = kinds();
    (kinds[work as usize].waiting, kinds[work as usize].done)
}
