//! Calls of different callers answered together on the CPU ([`Table::respond_merged`]): a call made while the table is
//! answering waits, and every call that waits when the answer ends shares the next pass over the table
//! ([`Table::respond_together`]). The table is read from memory once for all of them, not once a call.
//!
//! Nothing waits on purpose: a call made to a table that is not answering starts at once, alone. The pass in progress
//! is the only wait, so the busier the table, the more calls a pass carries. A pass carries whole calls, in the order
//! they were made, of one generation of the table, up to [`crate::CALL_REQUESTS`] requests in all (the first call
//! waiting is always taken). No call is refused here and none is dropped.

use crate::table::{Answers, AskedCall};
use crate::{request, Error, Table};
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};

type Answered = Box<dyn FnOnce(Result<Answers, Error>) + Send + 'static>;

/// A call that waits for the table's next pass.
struct Waiting {
    asked: AskedCall,
    call: Vec<u8>,
    /// The call's requests, by its length (1 for a call that is not whole requests: it is refused in its turn).
    requests: usize,
    answered: Answered,
}

/// A table's calls that wait for a pass, and whether a pass is in progress.
#[derive(Default)]
pub(crate) struct Together {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    answering: bool,
    waiting: VecDeque<Waiting>,
    /// Passes made, and calls answered in them.
    passes: u64,
    calls: u64,
}

impl Together {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn panicked() -> Error {
    Error::failed("the IPIR+SP answer panicked")
}

impl Table {
    /// Answers a call as [`Table::respond_at`] does on `asked`'s snapshot, on rayon's pool, and gives the result to
    /// `answered` there; it returns at once and does not block, so it can be called on the JavaScript thread. `asked`
    /// is dropped once the call is answered, before `answered` is called.
    ///
    /// A call the CPU answers shares its pass over the table with the other calls waiting when the pass starts (the
    /// module's text says which). Its answers are the bytes [`Table::respond_at`] gives it alone. A call a device
    /// answers, or one that places the table on its device again, is answered alone, as before.
    pub fn respond_merged(
        self: &Arc<Self>,
        asked: AskedCall,
        call: Vec<u8>,
        answered: impl FnOnce(Result<Answers, Error>) + Send + 'static,
    ) {
        if asked.on_device() || !self.cpu_answers() {
            let table = self.clone();
            rayon::spawn(move || {
                let result = catch_unwind(AssertUnwindSafe(|| {
                    table.respond_at(asked.snapshot(), &call)
                }))
                .unwrap_or_else(|_| Err(panicked()));
                drop(asked);
                answered(result);
            });
            return;
        }
        let requests = request::call_count(&self.setup, call.len()).unwrap_or(1);
        let mut state = self.together.state();
        state.waiting.push_back(Waiting {
            asked,
            call,
            requests,
            answered: Box::new(answered),
        });
        if state.answering {
            return;
        }
        state.answering = true;
        drop(state);
        let table = self.clone();
        rayon::spawn(move || table.answer_waiting());
    }

    /// Calls waiting for this table's next pass ([`Table::respond_merged`]), not counting those being answered.
    pub fn calls_waiting(&self) -> usize {
        self.together.state().waiting.len()
    }

    /// The passes made over this table for [`Table::respond_merged`]'s calls since it was built, and the calls
    /// answered in them: the calls a pass carried on average is the second over the first.
    pub fn merged(&self) -> (u64, u64) {
        let state = self.together.state();
        (state.passes, state.calls)
    }

    /// One pass after another, each over the calls waiting when it starts, until none waits.
    fn answer_waiting(self: Arc<Self>) {
        loop {
            let pass = {
                let mut state = self.together.state();
                let Some(first) = state.waiting.pop_front() else {
                    state.answering = false;
                    return;
                };
                let generation = first.asked.snapshot().generation();
                let mut requests = first.requests;
                let mut pass = vec![first];
                while let Some(next) = state.waiting.front() {
                    if next.asked.snapshot().generation() != generation
                        || requests + next.requests > crate::CALL_REQUESTS
                    {
                        break;
                    }
                    requests += next.requests;
                    pass.extend(state.waiting.pop_front());
                }
                state.passes += 1;
                state.calls += pass.len() as u64;
                pass
            };
            let results = catch_unwind(AssertUnwindSafe(|| {
                let calls: Vec<&[u8]> = pass.iter().map(|waiting| &waiting.call[..]).collect();
                self.respond_together(pass[0].asked.snapshot(), &calls)
            }))
            .ok()
            .filter(|results| results.len() == pass.len())
            .unwrap_or_else(|| pass.iter().map(|_| Err(panicked())).collect());
            for (waiting, result) in pass.into_iter().zip(results) {
                let Waiting {
                    asked, answered, ..
                } = waiting;
                drop(asked);
                // A caller's panic ends that caller's part only: the calls after it are still answered.
                let _ = catch_unwind(AssertUnwindSafe(move || answered(result)));
            }
        }
    }
}
