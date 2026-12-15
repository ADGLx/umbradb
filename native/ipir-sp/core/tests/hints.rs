//! One block's exact hints kept between its compiles (`src/hints.rs`): a block compiled from kept hints is the block
//! a compile from its cells alone gives (hints, masks, compiled matrix, answers), and what is kept is always the hints
//! of the cells kept with them, whatever was compiled, prepared, dropped or discarded meanwhile.
//!
//! `hints_time` measures a block's compile after a small change, with the hints kept and without. Ignored by default:
//! it wants an idle machine.
//!
//!   cargo test --release -p ipir-sp-core --test hints -- --ignored --nocapture

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{Run, Table, HINT_CROSSOVER};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

fn put(cells: &mut [u16], rows: usize, row: usize, col: usize, record: &[u16]) {
    for (i, &value) in record.iter().enumerate() {
        cells[(col + i) * rows + row] = value;
    }
}

fn record(len: usize, salt: u32) -> Vec<u16> {
    (0..len).map(|i| cell(i, salt)).collect()
}

/// Writes `record` to the table and to `cells`, the test's own copy of what the table holds.
fn write(table: &Table, cells: &mut [u16], rows: usize, row: usize, col: usize, record: &[u16]) {
    table.write(row, col, record).unwrap();
    put(cells, rows, row, col, record);
}

fn block_of(cells: &[u16], rows: usize, block: usize) -> &[u16] {
    &cells[block * rows * RING..(block + 1) * rows * RING]
}

/// The hints the table keeps are those of `cells`' block `block`, each computed from the cells.
fn assert_kept(table: &Table, cells: &[u16], rows: usize, block: usize, what: &str) {
    let info = table.hints_info();
    assert_eq!(
        info.block,
        Some(block),
        "{what}: the block whose hints are kept"
    );
    assert_eq!(info.bytes, RING * RING * 8, "{what}");
    let kept = table.kept_hints(block).unwrap();
    let whole = table.whole_hints(block_of(cells, rows, block)).unwrap();
    assert!(
        kept == whole,
        "{what}: the kept hints are not those of the cells"
    );
}

/// Every kind of change, compiled from the kept hints, gives what upstream's server over the same cells gives.
#[test]
fn a_block_compiled_from_kept_hints_equals_upstream() {
    for rows in [2048, 4096] {
        let mut cells = cells(rows, 2 * RING, 7);
        let (table, _) = table(rows, 2, &cells);
        // The build keeps its last block's hints.
        assert_kept(&table, &cells, rows, 1, "after the build");
        assert_eq!(table.hints_info().whole, 1);

        // A record of 49 cells along one row.
        write(&table, &mut cells, rows, 77, RING + 300, &record(49, 1));
        table.compile_block(1).unwrap();
        let info = table.hints_info();
        assert_eq!(
            (info.in_place, info.whole, info.recomputed_columns),
            (1, 1, 0)
        );
        assert_kept(&table, &cells, rows, 1, "49 cells");
        assert_equals_upstream(&table, rows, &cells, 10);

        // The edges of a column, of the block and of the values; nothing changed in between.
        write(&table, &mut cells, rows, 0, RING, &[0, 65535]);
        write(
            &table,
            &mut cells,
            rows,
            rows - 1,
            2 * RING - 2,
            &[65535, 0],
        );
        write(&table, &mut cells, rows, RING - 1, RING + 5, &[1]);
        write(&table, &mut cells, rows, rows - RING, RING + 5, &[2]);
        table.compile_block(1).unwrap();
        assert_kept(&table, &cells, rows, 1, "edges");
        assert_equals_upstream(&table, rows, &cells, 11);
        table.compile_block(1).unwrap();
        assert_eq!(table.hints_info().in_place, 3);
        assert_kept(&table, &cells, rows, 1, "no change");

        // A whole row of the block, and columns changed past the crossover (computed whole) and just under it.
        write(&table, &mut cells, rows, 500, RING, &record(RING, 2));
        for row in 0..rows {
            write(&table, &mut cells, rows, row, RING + 9, &[cell(row, 3)]);
        }
        for row in 0..HINT_CROSSOVER + 1 {
            write(
                &table,
                &mut cells,
                rows,
                row * 3,
                RING + 11,
                &[cell(row, 4) | 1],
            );
        }
        for row in 0..HINT_CROSSOVER - 2 {
            write(
                &table,
                &mut cells,
                rows,
                row * 5 + 1,
                RING + 12,
                &[cell(row, 5) | 1],
            );
        }
        table.compile_block(1).unwrap();
        let info = table.hints_info();
        assert_eq!(info.in_place, 4);
        assert!(
            (1..=2).contains(&info.recomputed_columns),
            "columns computed whole: {}",
            info.recomputed_columns
        );
        assert_kept(&table, &cells, rows, 1, "a row and dense columns");
        assert_equals_upstream(&table, rows, &cells, 12);

        // A change undone gives the hints back, word for word.
        let before = table.kept_hints(1).unwrap();
        let old = cells[(RING + 40) * rows + 3];
        write(&table, &mut cells, rows, 3, RING + 40, &[old ^ 0x5555]);
        table.compile_block(1).unwrap();
        assert!(table.kept_hints(1).unwrap() != before);
        write(&table, &mut cells, rows, 3, RING + 40, &[old]);
        table.compile_block(1).unwrap();
        assert!(table.kept_hints(1).unwrap() == before, "a change undone");

        // Another block: nothing kept for it, so it is compiled whole, and its hints are the ones kept from then on.
        write(&table, &mut cells, rows, 8, 100, &record(17, 6));
        let whole = table.hints_info().whole;
        table.compile_block(0).unwrap();
        assert_eq!(table.hints_info().whole, whole + 1);
        assert_kept(&table, &cells, rows, 0, "the other block");
        write(&table, &mut cells, rows, 9, 100, &record(17, 7));
        table.compile_block(0).unwrap();
        assert_eq!(table.hints_info().whole, whole + 1);
        assert_kept(&table, &cells, rows, 0, "the other block again");
        assert_equals_upstream(&table, rows, &cells, 13);
        assert_eq!(table.hints_info().candidates, 0);
        assert_eq!(table.hints_info().dropped, 0);
    }
}

/// A table that grows: the block records reach is compiled for the first time whole, then from its kept hints.
#[test]
fn a_block_gained_then_changed() {
    let rows = 2048;
    let mut cells = cells(rows, RING, 21);
    let (table, _) = Table::build(rows, 3, blocks(rows, &cells), cpu()).unwrap();
    assert_kept(&table, &cells, rows, 0, "after the build");
    cells.resize(2 * rows * RING, 0);
    for row in 0..4 {
        write(
            &table,
            &mut cells,
            rows,
            row,
            RING,
            &record(49, 30 + row as u32),
        );
    }
    table.compile_block(1).unwrap();
    assert_kept(&table, &cells, rows, 1, "the block gained");
    assert_equals_upstream(&table, rows, &cells, 20);
    for row in 4..8 {
        write(
            &table,
            &mut cells,
            rows,
            row,
            RING,
            &record(49, 30 + row as u32),
        );
        table.compile_block(1).unwrap();
    }
    assert_eq!(table.hints_info().in_place, 4);
    assert_kept(&table, &cells, rows, 1, "the block gained, changed");
    assert_equals_upstream(&table, rows, &cells, 21);
}

/// A prepared block's hints wait with it: the kept ones change when it is served and not before, and a prepared block
/// that is discarded, dropped or refused leaves them as they were.
#[test]
fn a_prepared_block_keeps_its_hints_to_itself_until_served() {
    let rows = 2048;
    let mut cells = cells(rows, 2 * RING, 41);
    let (table, _) = table(rows, 2, &cells);
    let kept = table.kept_hints(1).unwrap();

    // Discarded: nothing changes, and its place is free again.
    let a = record(49, 1);
    let run = [Run {
        row: 5,
        col: RING + 10,
        cells: &a,
    }];
    let prepared = table.prepare_block(1, None, &run).unwrap();
    assert_eq!(table.hints_info().candidates, 1);
    assert!(table.kept_hints(1).unwrap() == kept);
    assert!(table.discard(prepared.id));
    assert_eq!(table.hints_info().candidates, 0);
    assert_kept(&table, &cells, rows, 1, "after a discard");

    // Two of one block: the second finds the place taken and keeps no hints. Served, it leaves hints of other
    // cells kept for its block, so they are dropped; the first is dropped by the serve, with its hints.
    let first = table.prepare_block(1, None, &run).unwrap();
    let b = record(49, 2);
    let other = [Run {
        row: 6,
        col: RING + 10,
        cells: &b,
    }];
    let second = table.prepare_block(1, None, &other).unwrap();
    let info = table.hints_info();
    assert_eq!((info.candidates, info.not_kept), (1, 1));
    let served = table.serve(&[second.id]).unwrap();
    assert_eq!(served.dropped, vec![first.id]);
    put(&mut cells, rows, 6, RING + 10, &b);
    let info = table.hints_info();
    assert_eq!(
        (info.block, info.bytes, info.candidates, info.dropped),
        (None, 0, 0, 1)
    );
    assert_equals_upstream(&table, rows, &cells, 30);

    // Nothing kept: the next is compiled whole, and served with its hints.
    let whole = table.hints_info().whole;
    let third = table.prepare_block(1, None, &run).unwrap();
    assert_eq!(table.hints_info().whole, whole + 1);
    table.serve(&[third.id]).unwrap();
    put(&mut cells, rows, 5, RING + 10, &a);
    assert_kept(&table, &cells, rows, 1, "a prepared block served");
    assert_equals_upstream(&table, rows, &cells, 31);

    // Refused (its block was written since): the kept hints stay those of the served cells.
    let stale = table.prepare_block(1, None, &other).unwrap();
    write(&table, &mut cells, rows, 7, RING + 10, &b);
    assert!(table.serve(&[stale.id]).is_err());
    assert_kept(
        &table,
        &served_cells(&table, rows),
        rows,
        1,
        "after a refusal",
    );
    assert!(table.discard(stale.id));
    table.compile_block(1).unwrap();
    assert_kept(&table, &cells, rows, 1, "compiled after the refusal");
    assert_equals_upstream(&table, rows, &cells, 32);

    // Cells given whole, from the kept hints of the block they replace.
    let mut given = block_of(&cells, rows, 1).to_vec();
    put(&mut given, rows, 100, 20, &a);
    let in_place = table.hints_info().in_place;
    let whole_block = table.prepare_block(1, Some(&given), &[]).unwrap();
    assert_eq!(table.hints_info().in_place, in_place + 1);
    table.serve(&[whole_block.id]).unwrap();
    cells[rows * RING..].copy_from_slice(&given);
    assert_kept(&table, &cells, rows, 1, "cells given");
    assert_equals_upstream(&table, rows, &cells, 33);
}

/// The cells the table serves now, read from its view.
fn served_cells(table: &Table, _rows: usize) -> Vec<u16> {
    table
        .view()
        .blocks()
        .iter()
        .flat_map(|block| block.cells().to_vec())
        .collect()
}

/// A compile that ends after a later one of its block is dropped, and its hints with it.
#[test]
fn a_compile_that_comes_late_leaves_the_kept_hints() {
    let rows = 2048;
    let mut cells = cells(rows, 2 * RING, 51);
    let (table, _) = table(rows, 2, &cells);
    let early = table.begin_compile(1).unwrap();
    write(&table, &mut cells, rows, 12, RING + 1, &record(49, 1));
    let late = table.begin_compile(1).unwrap();
    let late = table.compile_aside(late).unwrap();
    assert!(!table.put_compiled(late).unwrap().dropped);
    assert_kept(&table, &cells, rows, 1, "the later compile");
    // The early one starts from the later one's hints, and is still its own cells' block.
    let early = table.compile_aside(early).unwrap();
    assert_eq!(table.hints_info().candidates, 1);
    assert!(table.put_compiled(early).unwrap().dropped);
    assert_eq!(table.hints_info().candidates, 0);
    assert_kept(
        &table,
        &cells,
        rows,
        1,
        "after the early compile was dropped",
    );
    assert_equals_upstream(&table, rows, &cells, 40);

    // Two blocks compiled at once: one keeps its hints, and whichever is served, what is kept is right.
    write(&table, &mut cells, rows, 13, 5, &record(16, 2));
    write(&table, &mut cells, rows, 13, RING + 5, &record(16, 3));
    let zero = table
        .compile_aside(table.begin_compile(0).unwrap())
        .unwrap();
    let one = table
        .compile_aside(table.begin_compile(1).unwrap())
        .unwrap();
    assert_eq!(table.hints_info().not_kept, 1);
    table.put_compiled(one).unwrap();
    // Block 1 was served from other cells without hints: its kept hints went.
    assert_eq!(table.hints_info().block, None);
    table.put_compiled(zero).unwrap();
    assert_kept(&table, &cells, rows, 0, "two blocks at once");
    assert_equals_upstream(&table, rows, &cells, 41);
}

/// Turned off, every block is compiled from its cells alone and nothing is kept; turned on again, it keeps them again.
#[test]
fn hints_turned_off_compile_every_block_whole() {
    let rows = 2048;
    let mut cells = cells(rows, 2 * RING, 61);
    let (table, _) = table(rows, 2, &cells);
    table.keep_hints(false);
    let info = table.hints_info();
    assert_eq!((info.on, info.block, info.bytes), (false, None, 0));
    for turn in 0..2 {
        write(
            &table,
            &mut cells,
            rows,
            turn,
            RING + 3,
            &record(49, turn as u32),
        );
        table.compile_block(1).unwrap();
    }
    let info = table.hints_info();
    assert_eq!((info.in_place, info.whole, info.block), (0, 3, None));
    assert_equals_upstream(&table, rows, &cells, 50);
    table.keep_hints(true);
    write(&table, &mut cells, rows, 2, RING + 3, &record(49, 9));
    table.compile_block(1).unwrap();
    assert_eq!(table.hints_info().whole, 4);
    write(&table, &mut cells, rows, 3, RING + 3, &record(49, 10));
    table.compile_block(1).unwrap();
    assert_eq!(table.hints_info().in_place, 1);
    assert_kept(&table, &cells, rows, 1, "turned on again");
    assert_equals_upstream(&table, rows, &cells, 51);
}

/// Two writers that compile one block while a reader answers: every answer is upstream's for a state the table had,
/// and what is kept at the end is right.
#[test]
fn writers_that_race_keep_right_hints() {
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 71);
    let (table, _) = table(rows, 2, &cells);
    let table = Arc::new(table);
    let stop = Arc::new(AtomicBool::new(false));
    let reader = {
        let (table, stop) = (table.clone(), stop.clone());
        std::thread::spawn(move || {
            let call = call(rows, 60);
            let mut read = 0;
            while !stop.load(Ordering::SeqCst) {
                let asked = table.ask(rows_read(rows).len());
                let snapshot = asked.snapshot();
                let served: Vec<u16> = snapshot
                    .blocks()
                    .iter()
                    .flat_map(|block| block.cells().to_vec())
                    .collect();
                let answers = table.respond_at(snapshot, &call).unwrap();
                assert_decodes(
                    rows,
                    &served,
                    &snapshot.published_masks(),
                    &answers.bytes,
                    60,
                );
                read += 1;
            }
            read
        })
    };
    let writers: Vec<_> = (0..2)
        .map(|w| {
            let table = table.clone();
            std::thread::spawn(move || {
                for turn in 0..6 {
                    let record = record(49, (w * 100 + turn) as u32);
                    table
                        .write(20 + w * 7 + turn, RING + w * 60, &record)
                        .unwrap();
                    let job = table.begin_compile(1).unwrap();
                    let aside = table.compile_aside(job).unwrap();
                    table.put_compiled(aside).unwrap();
                }
            })
        })
        .collect();
    for writer in writers {
        writer.join().unwrap();
    }
    // The last cells written are served by one more compile.
    table.compile_block(1).unwrap();
    stop.store(true, Ordering::SeqCst);
    assert!(reader.join().unwrap() > 0);
    let served = served_cells(&table, rows);
    let info = table.hints_info();
    assert_eq!(info.candidates, 0);
    if info.block.is_some() {
        assert_kept(&table, &served, rows, 1, "after the race");
    }
    assert_equals_upstream(&table, rows, &served, 61);
}

/// A block's compile after one record of 49 cells changed, with the hints kept and without.
#[test]
#[ignore = "a measurement: it wants an idle machine"]
fn hints_time() {
    println!("rayon threads: {}", rayon::current_num_threads());
    for (rows, label) in [(4096, "1M"), (14336, "10M")] {
        let cells = cells(rows, RING, 91);
        let (table, _) = Table::build(rows, 1, blocks(rows, &cells), cpu()).unwrap();
        let mut times = [Vec::new(), Vec::new()];
        let mut parts = [Vec::new(), Vec::new()];
        for turn in 0..16 {
            let kept = turn % 2 == 0;
            table.keep_hints(true);
            if !kept {
                table.keep_hints(false);
            } else if table.hints_info().block.is_none() {
                // Kept again by a compile that is not timed.
                table.compile_block(0).unwrap();
            }
            table
                .write(turn * 31 % rows, 64 + turn, &record(49, turn as u32))
                .unwrap();
            let start = Instant::now();
            let compiled = table.compile_block(0).unwrap();
            times[usize::from(!kept)].push(start.elapsed().as_secs_f64() * 1e3);
            parts[usize::from(!kept)].push((
                compiled.timing.hints.as_secs_f64() * 1e3,
                compiled.timing.packing.as_secs_f64() * 1e3,
            ));
        }
        let median = |v: &mut Vec<f64>| {
            v.sort_by(f64::total_cmp);
            v[v.len() / 2]
        };
        for (which, name) in [(1, "from the cells"), (0, "hints kept")] {
            let mut hints: Vec<f64> = parts[which].iter().map(|p| p.0).collect();
            let mut packing: Vec<f64> = parts[which].iter().map(|p| p.1).collect();
            println!(
                "{label} ({rows} rows), 49 cells changed, {name}: {:.1} ms (hints {:.1}, packing {:.1})",
                median(&mut times[which]),
                median(&mut hints),
                median(&mut packing)
            );
        }
        let info = table.hints_info();
        println!(
            "  compiles in place {}, whole {}",
            info.in_place, info.whole
        );
    }
}
