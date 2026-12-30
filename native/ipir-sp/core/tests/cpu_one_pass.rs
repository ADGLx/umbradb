//! The CPU's answer to a call in one pass over the table (`src/cpu.rs`) gives the words of upstream's answer, one
//! request after another (`CpuBackend::answer_each`), and the bytes of upstream's server.
//!
//! `one_pass_time` measures the two on this machine, the 10M table only with `UMBRADB_IPIR_SP_LARGE=1`. Ignored by
//! default: it wants an idle machine.
//!
//!   cargo test --release -p ipir-sp-core --test cpu_one_pass -- --ignored --nocapture

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{
    AnswerBackend, AnswerFailure, CheckedRequest, CpuBackend, CpuPacking, Table, TableView,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Answers a call both ways, and in one pass with the two packings kept for the checks: a tile of the compiled matrix
/// unpacked at a time, and upstream's. The host's own way reads the matrix where it is, as 32-bit words or, on a host
/// that bit-packs it, as the packed entries. Holds that all give the same words, and counts the requests compared.
#[derive(Default)]
struct BothWays {
    compared: AtomicUsize,
}

impl AnswerBackend for BothWays {
    fn name(&self) -> &str {
        "both-ways"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        let one_pass = CpuBackend.answer(table, requests)?;
        let each = CpuBackend.answer_each(table, requests)?;
        assert_eq!(one_pass.len(), requests.len());
        for (request, (ours, theirs)) in one_pass.iter().zip(&each).enumerate() {
            assert_eq!(ours.len(), table.cols());
            assert!(ours == theirs, "request {request} of {}", requests.len());
        }
        for packing in [CpuPacking::Unpacked, CpuPacking::Each] {
            let packed = CpuBackend
                .answer_packed(table, requests, packing)
                .expect("the profile's modulus is a power of two")?;
            assert!(packed == each, "with the packing {packing:?}");
        }
        self.compared.fetch_add(requests.len(), Ordering::Relaxed);
        Ok(one_pass)
    }
}

/// A call of `count` requests, each for another row.
fn call_of(rows: usize, count: usize, n: u64) -> Vec<u8> {
    (0..count)
        .flat_map(|i| request(rows, (i * 977 + 3) % rows, n + i as u64))
        .collect()
}

#[test]
fn one_pass_gives_the_words_of_one_request_after_another() {
    for (rows, served) in [(2048, 3), (4096, 2)] {
        let cells = cells(rows, served * RING, 71);
        let both = Arc::new(BothWays::default());
        let (table, _) = Table::build(rows, served, blocks(rows, &cells), both.clone()).unwrap();
        let server = upstream(rows, &cells);
        let mut asked = 0;
        // The packed entries are multiplied by four requests at a time, then two, then one.
        for count in [1, 2, 5, 7, 32] {
            let call = call_of(rows, count, 100 * count as u64);
            let answers = table.respond(&call).unwrap();
            assert_eq!(answers.count, count);
            assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
            assert_eq!(
                answers.bytes,
                upstream_answers(&server, &call),
                "a call of {count} to a {rows}-row table"
            );
            asked += count;
        }
        assert_eq!(both.compared.load(Ordering::Relaxed), asked);
    }
}

/// A block compiled again after its cells changed, and a block added, are answered in one pass as upstream answers
/// the table they make.
#[test]
fn one_pass_follows_a_changed_and_an_added_block() {
    let rows = 2048;
    let mut cells = cells(rows, 2 * RING, 72);
    let both = Arc::new(BothWays::default());
    let (table, _) = Table::build(rows, 3, blocks(rows, &cells), both.clone()).unwrap();
    let record = vector_record();
    table.write(5, RING + 7, &record).unwrap();
    for (i, &cell) in record.iter().enumerate() {
        cells[(RING + 7 + i) * rows + 5] = cell;
    }
    table.compile_block(1).unwrap();
    table.compile_block(2).unwrap();
    cells.extend(std::iter::repeat_n(0, rows * RING));
    let call = call_of(rows, 32, 7);
    let answers = table.respond(&call).unwrap();
    assert_eq!(
        answers.bytes,
        upstream_answers(&upstream(rows, &cells), &call)
    );
    assert_eq!(both.compared.load(Ordering::Relaxed), 32);
}

/// Times a call each way, and in one pass with each packing, and holds that all give the same words.
#[derive(Default)]
struct Timed {
    /// `(requests, [one pass, unpacked, upstream's packing, one after another] ms)` of each call.
    calls: Mutex<Vec<(usize, [f64; 4])>>,
}

impl AnswerBackend for Timed {
    fn name(&self) -> &str {
        "timed"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        let timed = |answer: &dyn Fn() -> Result<Vec<Vec<u64>>, AnswerFailure>| {
            let t = Instant::now();
            answer().map(|words| (words, t.elapsed().as_secs_f64() * 1e3))
        };
        let (one_pass, a) = timed(&|| CpuBackend.answer(table, requests))?;
        let packed = |packing| CpuBackend.answer_packed(table, requests, packing).unwrap();
        let (unpacked, b) = timed(&|| packed(CpuPacking::Unpacked))?;
        let (upstream, c) = timed(&|| packed(CpuPacking::Each))?;
        let (each, d) = timed(&|| CpuBackend.answer_each(table, requests))?;
        assert!(one_pass == each && unpacked == each && upstream == each);
        self.calls
            .lock()
            .unwrap()
            .push((requests.len(), [a, b, c, d]));
        Ok(one_pass)
    }
}

fn median(mut xs: Vec<f64>) -> f64 {
    xs.sort_by(f64::total_cmp);
    xs[xs.len() / 2]
}

#[test]
#[ignore = "a measurement: minutes, on an idle machine"]
fn one_pass_time() {
    println!("rayon threads {}", rayon::current_num_threads());
    let large = std::env::var_os("UMBRADB_IPIR_SP_LARGE").is_some();
    let shapes = [
        ("small", 2048, 2),
        ("wide", 10240, 2),
        ("1M", 4096, 6),
        ("10M", 14336, 17),
    ];
    for (name, rows, served) in shapes.into_iter().filter(|s| large || s.0 != "10M") {
        let cells = cells(rows, served * RING, 73);
        let timed = Arc::new(Timed::default());
        let (table, _) = Table::build(rows, served, blocks(rows, &cells), timed.clone()).unwrap();
        let storage = table.view().blocks()[0].preprocessed().matrix_storage();
        for count in [1, 2, 4, 8, 32] {
            let call = call_of(rows, count, 9);
            for _ in 0..8 {
                table.respond(&call).unwrap();
            }
            let calls = std::mem::take(&mut *timed.calls.lock().unwrap());
            let ms = |i: usize| median(calls[1..].iter().map(|c| c.1[i]).collect());
            println!(
                "{name} ({rows} × {}, matrix {}), call of {count}: one pass {:.2} ms (unpacked {:.2}, upstream's packing {:.2}), one after another {:.2} ms ({:.1}×)",
                served * RING,
                storage.label(),
                ms(0), ms(1), ms(2), ms(3),
                ms(3) / ms(0)
            );
        }
    }
}
