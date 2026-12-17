//! Calls of different callers answered together on the CPU (`src/together.rs`): each call gets the bytes it gets
//! alone, the calls that wait when a pass starts share it, and a pass carries one generation of the table and at most
//! a call's worth of requests.
//!
//! `together_time` measures callers that each send their next call when the last is answered, answered together and
//! each alone. Ignored by default: it wants an idle machine.
//!
//!   cargo test --release -p ipir-sp-core --test together -- --ignored --nocapture

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{Answers, Error, ErrorKind, Table};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// A call of `count` requests, each for another row.
fn call_of(rows: usize, count: usize, n: u64) -> Vec<u8> {
    (0..count)
        .flat_map(|i| request(rows, (i * 977 + 3) % rows, n + i as u64))
        .collect()
}

fn same(merged: &Result<Answers, Error>, alone: &Result<Answers, Error>, what: &str) {
    match (merged, alone) {
        (Ok(merged), Ok(alone)) => {
            assert!(merged.bytes == alone.bytes, "{what}: the bytes differ");
            assert_eq!(merged.count, alone.count, "{what}");
            assert_eq!(merged.generation, alone.generation, "{what}");
            assert_eq!(merged.backend, alone.backend, "{what}");
            assert_eq!(merged.warnings, alone.warnings, "{what}");
        }
        (Err(merged), Err(alone)) => assert_eq!(merged, alone, "{what}"),
        _ => panic!("{what}: one is answered and the other refused"),
    }
}

/// Keeps every worker of rayon's pool busy until dropped, so that calls made meanwhile all wait.
struct Held {
    release: Arc<(Mutex<bool>, Condvar)>,
    holder: Option<std::thread::JoinHandle<()>>,
}

fn hold_the_pool() -> Held {
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let entered = Arc::new(AtomicUsize::new(0));
    let (theirs, counted) = (release.clone(), entered.clone());
    let holder = std::thread::spawn(move || {
        rayon::broadcast(|_| {
            counted.fetch_add(1, Ordering::SeqCst);
            let mut released = theirs.0.lock().unwrap();
            while !*released {
                released = theirs.1.wait(released).unwrap();
            }
        });
    });
    while entered.load(Ordering::SeqCst) < rayon::current_num_threads() {
        std::thread::sleep(Duration::from_millis(1));
    }
    Held {
        release,
        holder: Some(holder),
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
        self.holder.take().map(|holder| holder.join());
    }
}

/// Makes each call with `respond_merged`, in order, and gives the results in that order once all are answered.
fn merged(table: &Arc<Table>, calls: &[Vec<u8>]) -> Vec<Result<Answers, Error>> {
    let (sender, receiver) = mpsc::channel();
    for (i, call) in calls.iter().enumerate() {
        let sender = sender.clone();
        let rows = table.rows();
        let asked = table.ask(call.len() / request(rows, 0, 0).len());
        table.respond_merged(asked, call.clone(), move |result| {
            sender.send((i, result)).unwrap();
        });
    }
    let mut results: Vec<Option<Result<Answers, Error>>> = calls.iter().map(|_| None).collect();
    for _ in calls {
        let (i, result) = receiver.recv_timeout(Duration::from_secs(120)).unwrap();
        results[i] = Some(result);
    }
    results.into_iter().map(Option::unwrap).collect()
}

/// Several calls answered in one pass get, each, what it gets alone: the same bytes, and a refused call refused alone.
#[test]
fn together_gives_each_call_what_it_gets_alone() {
    for (rows, served) in [(2048, 3), (4096, 2)] {
        let cells = cells(rows, served * RING, 81);
        let (table, _) = table(rows, served, &cells);
        let server = upstream(rows, &cells);
        let mut broken = call_of(rows, 2, 500);
        broken[0] ^= 0xff;
        let calls = [
            call_of(rows, 1, 100),
            call_of(rows, 5, 200),
            call_of(rows, 1, 300)[1..].to_vec(),
            call_of(rows, 32, 400),
            broken,
            call_of(rows, 1, 100),
        ];
        let views: Vec<&[u8]> = calls.iter().map(|call| &call[..]).collect();
        let snapshot = table.snapshot();
        let together = table.respond_together(&snapshot, &views);
        assert_eq!(together.len(), calls.len());
        for (i, (call, merged)) in calls.iter().zip(&together).enumerate() {
            same(
                merged,
                &table.respond_at(&snapshot, call),
                &format!("call {i} of {rows} rows"),
            );
        }
        for i in [0, 1, 3, 5] {
            assert!(
                together[i].as_ref().unwrap().bytes == upstream_answers(&server, &calls[i]),
                "call {i} against upstream's server"
            );
        }
        for i in [2, 4] {
            assert_eq!(
                together[i].as_ref().err().unwrap().kind(),
                ErrorKind::Refused
            );
        }
    }
}

/// Calls made while the pool is busy wait, and share the passes that follow: one pass for calls of 32 requests or
/// fewer in all, and a call that would take a pass over 32 requests starts the next.
#[test]
fn waiting_calls_share_a_pass() {
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 82);
    let (table, _) = table(rows, 2, &cells);
    let table = Arc::new(table);
    let snapshot = table.snapshot();

    let calls: Vec<Vec<u8>> = (0..6)
        .map(|i| call_of(rows, 1 + i % 3, 10 * i as u64))
        .collect();
    let held = hold_the_pool();
    let (sender, receiver) = mpsc::channel();
    for (i, call) in calls.iter().enumerate() {
        let sender = sender.clone();
        let asked = table.ask(1 + i % 3);
        table.respond_merged(asked, call.clone(), move |result| {
            sender.send((i, result)).unwrap()
        });
    }
    assert_eq!(table.calls_waiting(), calls.len());
    assert_eq!(table.merged(), (0, 0));
    drop(held);
    for _ in &calls {
        let (i, result) = receiver.recv_timeout(Duration::from_secs(120)).unwrap();
        same(
            &result,
            &table.respond_at(&snapshot, &calls[i]),
            &format!("call {i}"),
        );
    }
    assert_eq!(
        table.merged(),
        (1, 6),
        "six calls of 12 requests in all share one pass"
    );

    // 20 calls of 2 requests: 16 of them fill a pass, the other 4 share the next.
    let calls: Vec<Vec<u8>> = (0..20)
        .map(|i| call_of(rows, 2, 1000 + 10 * i as u64))
        .collect();
    let held = hold_the_pool();
    let (sender, receiver) = mpsc::channel();
    for (i, call) in calls.iter().enumerate() {
        let sender = sender.clone();
        table.respond_merged(table.ask(2), call.clone(), move |result| {
            sender.send((i, result)).unwrap()
        });
    }
    drop(held);
    for _ in &calls {
        let (i, result) = receiver.recv_timeout(Duration::from_secs(120)).unwrap();
        same(
            &result,
            &table.respond_at(&snapshot, &calls[i]),
            &format!("call {i} of 20"),
        );
    }
    assert_eq!(table.merged(), (3, 26));
    assert_eq!(table.calls_waiting(), 0);
}

/// A call made before a block changed and one made after do not share a pass: each is answered with the blocks
/// served when it was made.
#[test]
fn a_pass_carries_one_generation() {
    let rows = 2048;
    let mut cells = cells(rows, 2 * RING, 83);
    let (table, _) = table(rows, 2, &cells);
    let table = Arc::new(table);
    let before = upstream(rows, &cells);
    let (first, second) = (call_of(rows, 3, 1), call_of(rows, 2, 2));
    let asked_before = table.ask(3);
    let record = vector_record();
    table.write(5, RING + 7, &record).unwrap();
    for (i, &cell) in record.iter().enumerate() {
        cells[(RING + 7 + i) * rows + 5] = cell;
    }
    table.compile_block(1).unwrap();
    let asked_after = table.ask(2);
    assert_ne!(
        asked_before.snapshot().generation(),
        asked_after.snapshot().generation()
    );

    let held = hold_the_pool();
    let (sender, receiver) = mpsc::channel();
    let (a, b) = (sender.clone(), sender);
    table.respond_merged(asked_before, first.clone(), move |result| {
        a.send((0, result)).unwrap()
    });
    table.respond_merged(asked_after, second.clone(), move |result| {
        b.send((1, result)).unwrap()
    });
    drop(held);
    for _ in 0..2 {
        let (i, result) = receiver.recv_timeout(Duration::from_secs(120)).unwrap();
        let answers = result.unwrap();
        if i == 0 {
            assert!(
                answers.bytes == upstream_answers(&before, &first),
                "the call made before the change"
            );
        } else {
            assert!(
                answers.bytes == upstream_answers(&upstream(rows, &cells), &second),
                "the call made after"
            );
        }
    }
    assert_eq!(table.merged(), (2, 2));
}

/// Calls made from several threads at once are each answered as alone.
#[test]
fn callers_at_once_are_each_answered_as_alone() {
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 84);
    let (table, _) = table(rows, 2, &cells);
    let table = Arc::new(table);
    let snapshot = table.snapshot();
    std::thread::scope(|scope| {
        for caller in 0..6u64 {
            let (table, snapshot) = (&table, &snapshot);
            scope.spawn(move || {
                for round in 0..4u64 {
                    let calls: Vec<Vec<u8>> = (0..3)
                        .map(|i| {
                            call_of(
                                rows,
                                1 + (caller as usize + i) % 4,
                                1000 * caller + 100 * round + i as u64,
                            )
                        })
                        .collect();
                    for (call, result) in calls.iter().zip(merged(table, &calls)) {
                        same(
                            &result,
                            &table.respond_at(snapshot, call),
                            &format!("caller {caller}, round {round}"),
                        );
                    }
                }
            });
        }
    });
    let (passes, calls) = table.merged();
    assert_eq!(calls, 6 * 4 * 3);
    assert!(passes <= calls);
}

/// `callers` threads that each make their next call of one request when the last is answered, for `seconds`: the calls
/// answered a second, and the mean and the longest time a call took, in milliseconds.
fn closed_loop(
    table: &Arc<Table>,
    callers: usize,
    seconds: f64,
    together: bool,
) -> (f64, f64, f64) {
    let rows = table.rows();
    let stop = AtomicBool::new(false);
    let started = Instant::now();
    let times: Vec<Vec<f64>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..callers)
            .map(|caller| {
                let stop = &stop;
                scope.spawn(move || {
                    let call = call_of(rows, 1, 7 + caller as u64);
                    let mut times = Vec::new();
                    while !stop.load(Ordering::Relaxed) {
                        let t = Instant::now();
                        let (sender, receiver) = mpsc::channel();
                        let asked = table.ask(1);
                        if together {
                            table.respond_merged(asked, call.clone(), move |result| {
                                sender.send(result.is_ok()).unwrap()
                            });
                        } else {
                            // As the add-on answered a call before: a piece of work of its own on rayon's pool.
                            let (table, call) = (table.clone(), call.clone());
                            rayon::spawn(move || {
                                sender
                                    .send(table.respond_at(asked.snapshot(), &call).is_ok())
                                    .unwrap()
                            });
                        }
                        assert!(receiver.recv().unwrap());
                        times.push(t.elapsed().as_secs_f64() * 1e3);
                    }
                    times
                })
            })
            .collect();
        std::thread::sleep(Duration::from_secs_f64(seconds));
        stop.store(true, Ordering::Relaxed);
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let elapsed = started.elapsed().as_secs_f64();
    let all: Vec<f64> = times.into_iter().flatten().collect();
    (
        all.len() as f64 / elapsed,
        all.iter().sum::<f64>() / all.len() as f64,
        all.iter().copied().fold(0.0, f64::max),
    )
}

#[test]
#[ignore = "a measurement: minutes, on an idle machine"]
fn together_time() {
    println!("rayon threads {}", rayon::current_num_threads());
    for (name, rows, served, seconds) in [("1M", 4096, 6, 3.0), ("10M", 14336, 17, 5.0)] {
        let cells = cells(rows, served * RING, 85);
        let (table, _) = table(rows, served, &cells);
        let table = Arc::new(table);
        for callers in [1, 2, 4, 8, 16, 32, 64] {
            let (alone, alone_mean, alone_max) = closed_loop(&table, callers, seconds, false);
            let before = table.merged();
            let (merged, mean, max) = closed_loop(&table, callers, seconds, true);
            let after = table.merged();
            println!(
                "{name}, {callers} caller(s) of calls of 1: alone {alone:.1} calls/s (mean {alone_mean:.1} ms, longest {alone_max:.0} ms); together {merged:.1} calls/s (mean {mean:.1} ms, longest {max:.0} ms), {:.1} calls a pass; {:.1}×",
                (after.1 - before.1) as f64 / (after.0 - before.0) as f64,
                merged / alone
            );
        }
    }
}
