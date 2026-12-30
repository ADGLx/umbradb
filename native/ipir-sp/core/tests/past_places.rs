//! How many calls make the states of earlier heights again at a time: the calls that need one state share its making and
//! no thread waits for it; a call that finds every place taken is refused, one that starts nothing is not; and a call
//! that misses the states of several blocks makes them in one place. One test: the places are the process's.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::pools::{self, thread_priority, Pool};
use ipir_sp_core::{
    before_making_past, past_places, past_places_for, past_places_taken, set_past_places,
    CellBefore, Error, ErrorKind, PastBlock, PastCall, PastStarted, Priority, Run, Table,
    PAST_THREAD,
};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const ROWS: usize = 2048;
const HEIGHTS: usize = 7;

/// The states being made wait here while it is shut; and the threads that compiled one, with their priority and how
/// many threads their pool has.
static GATE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());
static THREADS: Mutex<Vec<(String, Priority, usize)>> = Mutex::new(Vec::new());

fn shut(shut: bool) {
    *GATE.0.lock().unwrap() = shut;
    GATE.1.notify_all();
}

fn at_the_gate() {
    let name = std::thread::current().name().unwrap_or("").to_string();
    let seen = (name, thread_priority(), rayon::current_num_threads());
    THREADS.lock().unwrap().push(seen);
    let mut held = GATE.0.lock().unwrap();
    while *held {
        held = GATE.1.wait(held).unwrap();
    }
}

/// A table of two blocks, whose cells (row 5, columns 10 and 2,058) change at every height, and the blocks replaced.
struct Followed {
    table: Table,
    first: Vec<u16>,
    replaced: Vec<[Arc<PastBlock>; 2]>,
}

/// The value both cells hold at height `h`.
fn value(h: usize) -> u16 {
    1000 + h as u16
}

impl Followed {
    fn start() -> Self {
        let first = cells(ROWS, 2 * RING, 21);
        let table = Table::build(ROWS, 2, blocks(ROWS, &first), cpu())
            .unwrap()
            .0;
        let mut replaced = Vec::new();
        for h in 1..=HEIGHTS {
            let ids = [10, RING + 10].map(|col| {
                let run = Run {
                    row: 5,
                    col,
                    cells: &[value(h)],
                };
                table.prepare_block(col / RING, None, &[run]).unwrap().id
            });
            let mut previous = table.serve(&ids).unwrap().previous;
            previous.sort_by_key(|block| block.index());
            let kept: Vec<_> = previous
                .into_iter()
                .map(|block| Arc::new(table.keep_past(block).unwrap()))
                .collect();
            replaced.push([kept[0].clone(), kept[1].clone()]);
        }
        Self {
            table,
            first,
            replaced,
        }
    }

    /// What answers height `g` now.
    fn past_call(&self, g: usize) -> PastCall {
        let before = |col: usize| match g {
            0 => self.first[col * ROWS + 5],
            g => value(g),
        };
        let changes = [10, RING + 10].map(|col| CellBefore {
            row: 5,
            col: col as u32,
            before: before(col),
        });
        self.table.take_past(
            self.table.snapshot(),
            2,
            &self.replaced[g],
            changes.to_vec(),
        )
    }

    /// The answers of a table built whole at height `g`.
    fn whole(&self, g: usize, call: &[u8]) -> Vec<u8> {
        let mut cells = self.first.clone();
        if g > 0 {
            for col in [10, RING + 10] {
                cells[col * ROWS + 5] = value(g);
            }
        }
        let (table, _) = Table::build(ROWS, 2, blocks(ROWS, &cells), cpu()).unwrap();
        table.respond(call).unwrap().bytes
    }

    fn let_go_all(&self) {
        for past in self.replaced.iter().flatten() {
            past.let_go();
        }
    }
}

/// `call` begun at height `g`: refused, or given on the receiver once no state of it is being made.
fn begin(t: &Followed, call: &[u8], g: usize) -> Result<Receiver<(PastStarted, String)>, Error> {
    let started = t.table.start_past(call, t.past_call(g))?;
    let (send, ready) = channel();
    started.when_made(move |past| {
        let thread = std::thread::current().name().unwrap_or("").to_string();
        send.send((past, thread)).unwrap();
    });
    Ok(ready)
}

#[test]
fn the_places_that_make_states_are_bounded_and_shared() {
    // One for each processor of this process, 4 at most.
    let cores = std::thread::available_parallelism().unwrap().get();
    assert_eq!(past_places(), past_places_for(cores));
    assert!((1..=4).contains(&past_places()));

    before_making_past(at_the_gate);
    let t = Followed::start();
    let call = request(ROWS, 5, 1);
    let bytes = |g: usize, ready: &Receiver<(PastStarted, String)>| {
        let (past, _) = ready.recv().unwrap();
        let answers = t.table.answer_past(&call, past).unwrap();
        assert!(answers.bytes == t.whole(g, &call), "height {g}");
    };

    // 48 calls at one height share the making of its states: one place, and no thread waits.
    t.let_go_all();
    set_past_places(4);
    shut(true);
    let started = Instant::now();
    let waiting: Vec<_> = (0..48).map(|_| begin(&t, &call, 2).unwrap()).collect();
    assert_eq!(past_places_taken(), 1);
    assert!(t.replaced[2].iter().all(|past| past.info().making));
    std::thread::sleep(Duration::from_millis(20));
    assert!(waiting.iter().all(|ready| ready.try_recv().is_err()));
    let asked = started.elapsed();
    shut(false);
    for (i, ready) in waiting.iter().enumerate() {
        let (past, thread) = ready.recv().unwrap();
        // Told on a thread of no pool, so that what it spawns runs on rayon's own.
        assert_eq!(thread, format!("{PAST_THREAD}-call"));
        if i % 16 == 0 {
            let answers = t.table.answer_past(&call, past).unwrap();
            assert!(answers.bytes == t.whole(2, &call), "after {asked:?}");
        }
    }
    for past in &t.replaced[2] {
        let info = past.info();
        assert!(info.loaded && info.made == 1, "{info:?}");
    }
    assert_eq!(past_places_taken(), 0);

    // With P places taken, a call at one more height is refused with nothing started; one at a height whose states are
    // being made shares them, and one whose states are in memory goes on.
    for places in [1, 2, 4] {
        t.let_go_all();
        t.replaced[6].iter().for_each(|past| {
            assert!(!past.info().loaded);
        });
        set_past_places(places);
        shut(true);
        let taken: Vec<_> = (0..places).map(|g| begin(&t, &call, g).unwrap()).collect();
        assert_eq!(past_places_taken(), places);
        let error = begin(&t, &call, 4).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::PastBusy);
        assert!(error.message().contains("nothing was answered"), "{error}");
        assert!(t.replaced[4].iter().all(|past| {
            let info = past.info();
            !info.making && !info.loaded
        }));
        // A request the scheme refuses is told first.
        let mut bad = call.clone();
        bad[5] ^= 1;
        let error = begin(&t, &bad, 4).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::Refused);
        let joined = begin(&t, &call, 0).unwrap();
        assert_eq!(past_places_taken(), places);
        shut(false);
        for (g, ready) in taken.iter().enumerate() {
            bytes(g, ready);
        }
        bytes(0, &joined);
        // Both states of a height are made in its one place, which is free once they are.
        assert_eq!(past_places_taken(), 0);
        bytes(4, &begin(&t, &call, 4).unwrap());
    }
    shut(true);
    let _ = begin(&t, &call, 5).unwrap();
    let loaded = begin(&t, &call, 4).unwrap();
    assert!(loaded.try_recv().is_ok(), "in memory: it goes on at once");
    shut(false);

    // Compiled on threads of their own, each a pool of one, none of a pool that answers, at the build pool's priority.
    let (send, build) = channel();
    pools::spawn_build(Pool::Build, thread_priority, move |priority| {
        send.send(priority.unwrap()).unwrap();
    })
    .unwrap();
    let build = build.recv().unwrap();
    if cfg!(any(target_os = "linux", target_os = "macos")) {
        assert_ne!(build, thread_priority());
    }
    let threads = THREADS.lock().unwrap();
    assert!(threads.len() > 10);
    for thread in threads.iter() {
        assert_eq!(thread, &(PAST_THREAD.to_string(), build, 1));
    }
}
