//! Column blocks compiled on this Mac's GPU by the `metal` backend, against the CPU's compile:
//!
//! - a block compiled on the GPU gives the NVIDIA benchmark's digest of every output word
//!   (`tests/data/benchmark-block-build.json`: the hint masks, both public masks, the compiled matrix), and both masks
//!   and the matrix's words equal the CPU's compile of the same cells;
//! - a table on `metal` follows a run of changes beside a table on the CPU (`followed/`): blocks compiled alone,
//!   prepared and served together, past the served ones; after each, the same masks file, blocks, past states,
//!   answers and answers at earlier heights, every block compiled on the GPU and installed there;
//! - calls made while blocks compile on the GPU are answered, with the CPU's bytes; tables of several shapes compiled
//!   at once each equal the CPU's;
//! - a step's blocks compiled on the GPU are installed in one submission, none copied from the host;
//! - a table's build compiles every served block on the GPU and installs it there, none copied from the host, and
//!   equals the CPU's; a block the GPU does not compile (a fault, a failed command buffer, no room in the memory
//!   budget) is the CPU's, with a warning, and the build goes on;
//! - a compile the shared layer fails, one whose command buffer fails, and one with no room in the memory budget are
//!   the CPU's, with a warning; the build's footprint and the shapes it refuses.
//!
//! Each test is skipped, with the reason, where `metal` did not pass its probe, and fails there instead with
//! `UMBRADB_IPIR_SP_GPU_REQUIRED=1`. The blocks of 4,096 rows and more of the digests file run with
//! `UMBRADB_IPIR_SP_LARGE=1`.
#![cfg(all(feature = "metal", target_os = "macos"))]

mod common;
mod followed;

use common::*;
use followed::{run_cells, run_of_changes, ROWS};
use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::device::{words, BlockBuild, BuildPrep, Device, Fault};
use ipir_sp_core::metal::MetalBackend;
use ipir_sp_core::probe::METAL;
use ipir_sp_core::{AnswerBackend, Backends, Settings, Table};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// The tests' `metal` backend as its own type, and as tables are placed on it; `None` (printed) where it did not pass
/// its probe.
fn metal() -> Option<(&'static Arc<MetalBackend>, Arc<dyn AnswerBackend>)> {
    device_or_skip(METAL)?;
    let backend = probed().metal().expect("metal passed its probe");
    Some((backend, placed_on(probed())))
}

/// `backends`' `metal`, as tables are placed on it.
fn placed_on(backends: &Backends) -> Arc<dyn AnswerBackend> {
    backends.placement(Some(METAL)).unwrap()[0].clone()
}

/// The backends of a process of its own (its own counts and budget), probed with `settings`; its `metal` must pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(test_settings(settings)).unwrap();
    assert!(
        backends.metal().is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

fn large() -> bool {
    std::env::var("UMBRADB_IPIR_SP_LARGE").is_ok_and(|v| v == "1")
}

fn vectors() -> Value {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/benchmark-block-build.json");
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

/// The benchmark's cells of one column block: `rows` × 2,048, column-major, one `u32` of
/// `ChaCha20Rng::seed_from_u64(seed)` a cell, cut to 16 bits.
fn benchmark_cells(rows: usize, seed: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(seed);
    (0..rows * RING).map(|_| rng.next_u32() as u16).collect()
}

fn sha_u64(h: &mut Sha256, words: &[u64]) {
    for chunk in words.chunks(1 << 12) {
        h.update(
            chunk
                .iter()
                .flat_map(|x| x.to_le_bytes())
                .collect::<Vec<u8>>(),
        );
    }
}

/// The benchmark's `pack_digest` of a block's output words as the GPU gives them (`gpu_digest`): the hint masks, then
/// the two masks, the matrix's storage label (`i32`), its rows, columns and modulus, and its canonical words.
fn gpu_digest(hints: &[u64], mask: &[u64], other: &[u64], matrix: &[i32], q: u64) -> [String; 3] {
    let mut h = Sha256::new();
    sha_u64(&mut h, hints);
    let hints = h.finalize();
    let mut p = Sha256::new();
    sha_u64(&mut p, mask);
    sha_u64(&mut p, other);
    p.update("i32");
    sha_u64(&mut p, &[RING as u64, 2 * RING as u64, q]);
    let canonical: Vec<u64> = matrix
        .iter()
        .map(|&x| i128::from(x).rem_euclid(i128::from(q)) as u64)
        .collect();
    sha_u64(&mut p, &canonical);
    let packing = p.finalize();
    let mut all = Sha256::new();
    all.update(hints);
    all.update(packing);
    [hex(&all.finalize()), hex(&hints), hex(&packing)]
}

/// One block of `cells` compiled by the CPU (a table of one block, `Table::build`).
fn compiled_on_the_cpu(rows: usize, cells: &[u16]) -> Arc<ipir_sp_core::ServedBlock> {
    let (table, _) = Table::build(rows, 1, vec![cells.to_vec()], cpu()).unwrap();
    table.snapshot().blocks()[0].clone()
}

#[test]
fn a_block_compiled_on_the_gpu_has_the_benchmarks_digests_and_the_cpus_masks_and_matrix() {
    let Some((metal, _)) = metal() else { return };
    let v = vectors();
    assert_eq!(v["storage"], "i32");
    let mut checked = 0;
    for e in v["blocks"].as_array().unwrap() {
        let rows = e["rows"].as_u64().unwrap() as usize;
        let seed = e["seed"].as_u64().unwrap();
        if rows != ROWS && !large() {
            continue;
        }
        let cells = benchmark_cells(rows, seed);
        let prep = BuildPrep::for_rows(rows).unwrap();
        let build = BlockBuild {
            index: 0,
            rows,
            cells: &cells,
            prep: &prep,
        };
        let (built, hints) = metal.compile_with_hints(&build).unwrap();
        assert_eq!(hints.len(), RING * RING);
        let [all, h, packing] = gpu_digest(
            &hints,
            &built.mask,
            &built.other_mask,
            &built.matrix,
            prep.q,
        );
        let want = |key: &str| e[key].as_str().unwrap().to_string();
        assert_eq!(h, want("hints"), "{rows} rows, seed {seed}: the hint masks");
        assert_eq!(
            packing,
            want("packing"),
            "{rows} rows, seed {seed}: the masks and the matrix"
        );
        assert_eq!(all, want("digest"), "{rows} rows, seed {seed}");
        // The CPU's compile of the same cells: the same two masks and the same matrix words.
        let cpu = compiled_on_the_cpu(rows, &cells);
        let pre = cpu.preprocessed();
        assert!(
            built.mask == pre.mask(),
            "{rows} rows, seed {seed}: the first mask"
        );
        assert!(
            built.other_mask == pre.other_mask().unwrap(),
            "{rows} rows, seed {seed}: the second mask"
        );
        assert!(
            built.matrix == words(&cpu).unwrap().words,
            "{rows} rows, seed {seed}: the matrix's words"
        );
        checked += 1;
    }
    assert!(checked >= 8, "{checked} blocks");
    let (builds, _) = metal.take_timings();
    if let Some(t) = builds.last() {
        eprintln!("the last compile: {t:?}");
    }
}

#[test]
fn a_table_whose_blocks_are_compiled_on_the_gpu_equals_one_compiled_on_the_cpu() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = backends.metal().unwrap();
    let t = run_of_changes(&placed_on(&backends), METAL);
    // Every block, the build's two and the seven compiled since, was compiled on the GPU and installed from its copy
    // there: the host copied none.
    let counts = metal.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (9, 0, 9),
        "{counts:?}"
    );
    assert_eq!(
        metal.upload_counts().blocks,
        0,
        "no block compiled on the GPU was copied from the host"
    );
    assert_eq!(metal.building_bytes(), 0, "every copy installed is freed");
    t.check_kept(514);
}

#[test]
fn calls_made_while_a_block_compiles_on_the_gpu_are_answered_with_the_cpus_bytes() {
    if metal().is_none() {
        return;
    }
    // A process of its own: holding its compiles holds no other test's.
    let backends = process(Settings::default());
    let metal = backends.metal().unwrap();
    let device = placed_on(&backends);
    let rows = 4096;
    let first = cells(rows, 2 * RING, 901);
    let on_cpu = Table::build(rows, 3, blocks(rows, &first), cpu())
        .unwrap()
        .0;
    let on_device = Arc::new(
        Table::build_placed(rows, 3, blocks(rows, &first), &[device, cpu()])
            .unwrap()
            .0,
    );
    let (call, _) = call_of(rows, 4, 900);
    let before = on_cpu.respond(&call).unwrap();
    assert_eq!(on_device.respond(&call).unwrap().backend, METAL);
    // Held at its start: calls made meanwhile are answered on the GPU with the blocks served before, so the compile
    // holds nothing they need.
    metal.hold_compiles(true);
    for t in [&on_cpu, &*on_device] {
        t.write(11, RING + 7, &run_cells(49, 31)).unwrap();
    }
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || table.compile_block(1));
    let came = metal.wait_for_held_compiles(1, Duration::from_secs(60));
    let (sent, received) = mpsc::channel();
    let (table, call_now) = (on_device.clone(), call.clone());
    std::thread::spawn(move || {
        for _ in 0..3 {
            sent.send(table.respond(&call_now)).unwrap();
        }
    });
    let held: Vec<_> = (0..3)
        .map(|_| received.recv_timeout(Duration::from_secs(60)))
        .collect();
    metal.hold_compiles(false);
    assert!(came, "the compile did not come");
    for answers in held {
        let answers = answers
            .expect("a call made during a held compile waited for it")
            .unwrap();
        assert_eq!(answers.backend, METAL, "{:?}", answers.warnings);
        assert_eq!(answers.generation, before.generation);
        assert!(
            answers.bytes == before.bytes,
            "an answer during the held compile"
        );
    }
    let done = compiling.join().unwrap().unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    on_cpu.compile_block(1).unwrap();
    let before = on_cpu.respond(&call).unwrap();
    // Running: calls made until the compile ends, beside its work on the GPU.
    for t in [&on_cpu, &*on_device] {
        t.write(12, RING + 9, &run_cells(49, 32)).unwrap();
    }
    // The compile on a thread of its own (no rayon worker: the GPU compiles), calls made from here until it ends.
    let origin = Instant::now();
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || {
        let start = origin.elapsed();
        let done = table.compile_block(1);
        (start, origin.elapsed(), done)
    });
    let mut calls = Vec::new();
    while !compiling.is_finished() {
        let start = origin.elapsed();
        let answers = on_device.respond(&call).unwrap();
        calls.push((start, origin.elapsed(), answers));
    }
    let (compile_start, compile_end, done) = compiling.join().unwrap();
    let done = done.unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    on_cpu.compile_block(1).unwrap();
    let after = on_cpu.respond(&call).unwrap();
    let mut during = 0;
    for (start, end, answers) in &calls {
        assert_eq!(answers.backend, METAL, "{:?}", answers.warnings);
        assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
        let expected = if answers.generation == before.generation {
            &before
        } else {
            &after
        };
        assert_eq!(answers.generation, expected.generation);
        assert!(
            answers.bytes == expected.bytes,
            "an answer during the compile"
        );
        if *start >= compile_start && *end <= compile_end {
            during += 1;
        }
    }
    // On the hosted runners' paravirtual GPU a call seems to wait for the compile's work: counted there, not asserted.
    let adapter = metal.adapter();
    if !adapter.contains("Paravirtual") {
        assert!(
            during >= 1,
            "no call was made and answered while the block compiled ({} calls, the compile {:?} to {:?}, on {adapter})",
            calls.len(),
            compile_start,
            compile_end
        );
    }
    let answered = on_device.respond(&call).unwrap();
    assert_eq!(
        (answered.backend.as_str(), answered.generation),
        (METAL, after.generation)
    );
    assert!(answered.bytes == after.bytes);
    eprintln!(
        "{during} calls of 4 answered while the block compiled ({:.1} ms) on {adapter}",
        (compile_end - compile_start).as_secs_f64() * 1e3
    );
}

/// A table on the CPU and one on `device`, `rows` × `served` blocks of `capacity`, from the same cells.
fn twin_tables(
    device: &Arc<dyn AnswerBackend>,
    rows: usize,
    capacity: usize,
    served: usize,
    salt: u32,
) -> [Table; 2] {
    let cells = cells(rows, served * RING, salt);
    let on_cpu = Table::build(rows, capacity, blocks(rows, &cells), cpu())
        .unwrap()
        .0;
    let on_device = Table::build_placed(
        rows,
        capacity,
        blocks(rows, &cells),
        &[device.clone(), cpu()],
    )
    .unwrap()
    .0;
    assert_eq!(on_device.backend(), METAL);
    [on_cpu, on_device]
}

/// The two tables serve the same masks file and matrix words, and answer a call the same, the device's on it.
fn same(twins: &[Table; 2], n: u64) {
    let [on_cpu, on_device] = twins;
    assert!(
        on_cpu.published_masks() == on_device.published_masks(),
        "the masks file"
    );
    for (x, y) in on_cpu.view().blocks().iter().zip(on_device.view().blocks()) {
        assert!(
            words(x).unwrap() == words(y).unwrap(),
            "block {}",
            x.index()
        );
        assert!(x.masks() == y.masks());
    }
    let (call, _) = call_of(on_cpu.rows(), 32, n);
    let answered = on_device.respond(&call).unwrap();
    assert_eq!(answered.backend, METAL, "{:?}", answered.warnings);
    assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
}

#[test]
fn blocks_of_tables_of_several_shapes_compiled_at_once_each_equal_the_cpus() {
    let Some((metal, device)) = metal() else {
        return;
    };
    let shapes = [(2048, 2), (4096, 2), (6144, 1), (2048, 1)];
    let tables: Vec<[Table; 2]> = shapes
        .iter()
        .enumerate()
        .map(|(i, &(rows, served))| twin_tables(&device, rows, 3, served, 910 + i as u32))
        .collect();
    let compiled = metal.compile_counts().compiled;
    std::thread::scope(|s| {
        for (i, pair) in tables.iter().enumerate() {
            for t in pair {
                t.write(i + 1, 3, &run_cells(49, 40 + i as u32)).unwrap();
            }
            let on_device = &pair[1];
            s.spawn(move || {
                let done = on_device.compile_block(0).unwrap();
                assert!(done.warnings.is_empty(), "{:?}", done.warnings);
            });
        }
    });
    assert!(metal.compile_counts().compiled >= compiled + shapes.len() as u64);
    for (i, pair) in tables.iter().enumerate() {
        pair[0].compile_block(0).unwrap();
        same(pair, 920 + i as u64);
    }
}

#[test]
fn a_step_of_blocks_compiled_on_the_gpu_is_installed_in_one_submission_and_none_is_copied_from_the_host(
) {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = backends.metal().unwrap();
    let first = cells(ROWS, 2 * RING, 931);
    let table = Table::build_placed(ROWS, 4, blocks(ROWS, &first), &[placed_on(&backends)])
        .unwrap()
        .0;
    let (call, picked) = call_of(ROWS, 32, 930);
    assert_eq!(table.respond(&call).unwrap().backend, METAL);
    let (uploads, compiles) = (metal.upload_counts(), metal.compile_counts());
    // While the copies are held, three blocks (two replaced, one added) are prepared on the GPU and served together.
    metal.hold_uploads(true);
    let fresh = cells(ROWS, 3 * RING, 932);
    let ids: Vec<u64> = fresh
        .chunks_exact(ROWS * RING)
        .enumerate()
        .map(|(block, cells)| table.prepare_block(block, Some(cells), &[]).unwrap().id)
        .collect();
    let served = table.serve(&ids).unwrap();
    assert_eq!(
        (served.served, served.warnings.len()),
        (3, 0),
        "{:?}",
        served.warnings
    );
    assert_eq!(metal.compile_counts().compiled, compiles.compiled + 3);
    assert_eq!(metal.compile_counts().installed, compiles.installed);
    // The next call brings the device up to date: the three blocks installed from their copies on the GPU in one
    // submission, nothing copied from the host.
    let answers = table.respond(&call).unwrap();
    metal.hold_uploads(false);
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (METAL, 0)
    );
    assert!(answers.bytes == upstream_answers(&upstream(ROWS, &fresh), &call));
    assert_decodes_picked(
        ROWS,
        &fresh,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let after = metal.compile_counts();
    assert_eq!(
        (
            after.installed - compiles.installed,
            after.submissions - compiles.submissions
        ),
        (3, 1)
    );
    assert_eq!(metal.upload_counts(), uploads);
    assert_eq!(metal.building_bytes(), 0);
    // Without a memory budget, one set of working buffers is kept for the next compile of this shape and each compile
    // that ran at once with it: the probe's, then the build's two blocks (at once, or one after the other), then the
    // three prepared one after another.
    let need = metal.device().build_footprint(ROWS).unwrap();
    let kept = metal.kept_build_bytes();
    assert!(
        kept == need.working || kept == 2 * need.working,
        "{kept} bytes kept, {} a set",
        need.working
    );
    let (_, installs) = metal.take_timings();
    assert_eq!(installs.last().map(|i| i.blocks), Some(3), "{installs:?}");
}

#[test]
fn a_build_that_fails_is_compiled_on_the_cpu_with_a_warning() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = backends.metal().unwrap();
    let device = placed_on(&backends);
    let twins = twin_tables(&device, ROWS, 4, 2, 941);
    let [on_cpu, on_device] = &twins;
    // A call installs the build's blocks, which the upload thread may not have yet: otherwise the next step can replace
    // block 0 first, and its copy on the GPU is dropped uninstalled.
    same(&twins, 939);
    assert_eq!(metal.compile_counts().installed, 2);
    // A fault of the shared layer: the device refuses the compile's buffers before it starts.
    metal.inject(Fault::Compile);
    for t in &twins {
        t.write(1, 2, &run_cells(10, 51)).unwrap();
    }
    let done = on_device.compile_block(0).unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].starts_with(
            "block 0 was compiled on the CPU: the metal backend did not compile it on its device (out of memory"
        ),
        "{}",
        done.warnings[0]
    );
    on_cpu.compile_block(0).unwrap();
    same(&twins, 940);
    // The GPU's own failure, once its command buffer ran, met by a prepared block: said when the set is served.
    metal.fail_next_builds(1);
    let runs = run_cells(25, 52);
    let run = [ipir_sp_core::Run {
        row: 6,
        col: RING + 40,
        cells: &runs,
    }];
    let ids: Vec<u64> = twins
        .iter()
        .map(|t| t.prepare_block(1, None, &run).unwrap().id)
        .collect();
    on_cpu.serve(&ids[..1]).unwrap();
    let set = on_device.serve(&ids[1..]).unwrap();
    assert_eq!(set.warnings.len(), 1, "{:?}", set.warnings);
    assert!(
        set.warnings[0].ends_with(
            "(the Metal command buffer of the block's compile failed (a test's switch))"
        ),
        "{}",
        set.warnings[0]
    );
    same(&twins, 941);
    // The build's two blocks were compiled on the GPU and installed; the two compiled since fell back.
    let counts = metal.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (2, 2, 2),
        "{counts:?}"
    );
    assert_eq!(metal.building_bytes(), 0, "a failed compile holds nothing");
    // The next compile is the GPU's again.
    for t in &twins {
        t.write(2, RING + 3, &run_cells(10, 53)).unwrap();
    }
    let done = on_device.compile_block(1).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    on_cpu.compile_block(1).unwrap();
    same(&twins, 942);
    assert_eq!(metal.compile_counts().compiled, 3);
}

#[test]
fn a_compile_without_room_in_the_memory_budget_is_the_cpus() {
    let Some((metal, _)) = metal() else { return };
    let need = metal.device().build_footprint(ROWS).unwrap();
    let table = metal.device().footprint(ROWS, 4).unwrap();
    let base = table.resident + table.scratch;
    // Half a compile's room: the CPU compiles, and says why.
    let backends = process(Settings {
        memory_budget: Some(base + (need.working + need.block) / 2),
        ..Settings::default()
    });
    let twins = twin_tables(&placed_on(&backends), ROWS, 4, 2, 951);
    for t in &twins {
        t.write(1, 2, &run_cells(10, 61)).unwrap();
    }
    let done = twins[1].compile_block(0).unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].contains("no room in the memory budget: a block's compile needs"),
        "{}",
        done.warnings[0]
    );
    twins[0].compile_block(0).unwrap();
    same(&twins, 950);
    // Room for one: the GPU compiles, and the block's bytes are counted until it is installed.
    let backends = process(Settings {
        memory_budget: Some(base + need.working + need.block),
        ..Settings::default()
    });
    let metal = backends.metal().unwrap();
    let twins = twin_tables(&placed_on(&backends), ROWS, 4, 2, 952);
    // The build's blocks on the GPU (a call brings them there): what their compiles held is let go.
    same(&twins, 952);
    assert_eq!(metal.building_bytes(), 0);
    metal.hold_uploads(true);
    for t in &twins {
        t.write(1, 2, &run_cells(10, 62)).unwrap();
    }
    let done = twins[1].compile_block(0).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(metal.building_bytes(), need.block);
    twins[0].compile_block(0).unwrap();
    same(&twins, 951);
    metal.hold_uploads(false);
    assert_eq!(metal.building_bytes(), 0);
    // With a budget, nothing is kept between compiles: the budget counted all the compile held.
    assert_eq!(metal.kept_build_bytes(), 0);
}

#[test]
fn a_table_built_on_the_gpu_has_every_block_compiled_and_installed_there() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = backends.metal().unwrap();
    let device = placed_on(&backends);
    // Every served block of a build compiled on the GPU and installed there, none copied from the host; the table the
    // CPU's.
    let mut kept = Vec::new();
    for (rows, capacity, served, salt) in [(ROWS, 4, 4, 961), (4096, 3, 3, 962), (6144, 2, 1, 963)]
    {
        let (counts, uploads) = (metal.compile_counts(), metal.upload_counts());
        let twins = twin_tables(&device, rows, capacity, served, salt);
        assert!(
            twins[1].build_warnings().is_empty(),
            "{:?}",
            twins[1].build_warnings()
        );
        same(&twins, u64::from(salt));
        let now = metal.compile_counts();
        let served = served as u64;
        assert_eq!(
            (
                now.compiled - counts.compiled,
                now.fell_back - counts.fell_back,
                now.installed - counts.installed
            ),
            (served, 0, served),
            "{now:?}"
        );
        assert_eq!(metal.upload_counts(), uploads, "copied from the host");
        assert_eq!(metal.building_bytes(), 0);
        kept.push(twins);
    }
    // A fault of the shared layer at one block: that block is the CPU's, with the warning, the others the GPU's.
    metal.inject(Fault::Compile);
    let (counts, uploads) = (metal.compile_counts(), metal.upload_counts());
    let faulted = twin_tables(&device, ROWS, 4, 3, 964);
    let warnings = faulted[1].build_warnings();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].contains(
            " was compiled on the CPU: the metal backend did not compile it on its device (out of memory"
        ),
        "{}",
        warnings[0]
    );
    same(&faulted, 964);
    let now = metal.compile_counts();
    assert_eq!(
        (
            now.compiled - counts.compiled,
            now.fell_back - counts.fell_back,
            now.installed - counts.installed
        ),
        (2, 1, 2),
        "{now:?}"
    );
    assert_eq!(metal.upload_counts().blocks - uploads.blocks, 1);
    // The GPU's own failure, once its command buffer ran, at one block.
    metal.fail_next_builds(1);
    let twins = twin_tables(&device, ROWS, 4, 2, 965);
    let warnings = twins[1].build_warnings();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].ends_with(
            "(the Metal command buffer of the block's compile failed (a test's switch))"
        ),
        "{}",
        warnings[0]
    );
    same(&twins, 965);
    // Released, the tables leave nothing on the GPU but the working buffers kept for later compiles.
    drop((kept, faulted, twins));
    assert_eq!(metal.total_device_bytes(), 0);
    assert_eq!(metal.building_bytes(), 0);
}

#[test]
fn a_build_without_room_in_the_memory_budget_is_compiled_on_the_cpu() {
    let Some((metal, _)) = metal() else { return };
    let need = metal.device().build_footprint(ROWS).unwrap();
    let table = metal.device().footprint(ROWS, 4).unwrap();
    // Half a compile's room beside the table and a call: every block of the build is the CPU's, with the warning.
    let backends = process(Settings {
        memory_budget: Some(table.resident + table.scratch + (need.working + need.block) / 2),
        ..Settings::default()
    });
    let metal = backends.metal().unwrap();
    let twins = twin_tables(&placed_on(&backends), ROWS, 4, 3, 971);
    let warnings = twins[1].build_warnings();
    assert_eq!(warnings.len(), 3, "{warnings:?}");
    assert!(
        warnings
            .iter()
            .all(|w| w.contains("no room in the memory budget: a block's compile needs")),
        "{warnings:?}"
    );
    same(&twins, 971);
    let counts = metal.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (0, 3, 0),
        "{counts:?}"
    );
    assert_eq!(metal.upload_counts().blocks, 3);
    assert_eq!(metal.building_bytes(), 0);
}

#[test]
fn the_build_footprint_counts_what_a_compile_holds_and_refuses_shapes_the_kernels_do_not_take() {
    let Some((metal, _)) = metal() else { return };
    // The kernels compiled, and the probe's block compiled on the GPU equals the CPU's compile.
    assert_eq!(metal.builds_refused(), None);
    assert!(metal.device().compiles());
    assert_eq!(metal.compiles_refused(), None);
    assert!(
        !probed()
            .report()
            .log
            .iter()
            .any(|line| line.contains("compiles no column block")),
        "{:?}",
        probed().report().log
    );
    for rows in [2048, 14_336, 32_768] {
        let need = metal.device().build_footprint(rows).unwrap();
        let cells = (rows * RING * 2) as u64;
        let prep = BuildPrep::for_rows(rows).unwrap();
        let tables: u64 = prep
            .sections()
            .iter()
            .map(|(_, words)| (4 * words.len() as u64).max(16))
            .sum();
        // The stages' buffers (352 MiB), the cells as the kernels read them, the constant tables; the block's pair.
        assert_eq!(need.working, (352 << 20) + cells + tables, "{rows} rows");
        assert_eq!(need.block, cells + (32 << 20), "{rows} rows");
    }
    for rows in [0, 1000, 34_816] {
        let refused = metal.device().build_footprint(rows).unwrap_err();
        assert_eq!(
            refused,
            format!("the Metal block build takes tables of 2048 to 32768 rows in steps of 2048, not {rows}")
        );
    }
    // A table the profile does not take is refused before: no setup of 1,000 rows exists.
    assert!(TableSetup::new(1000, RING).is_err());
}
