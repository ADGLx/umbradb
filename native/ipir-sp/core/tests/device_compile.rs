//! A column block compiled on a device, through the stand-in device (`stand_in/`), which compiles with the CPU's
//! calls, hands the parts back as a device reads them back, and answers from what it holds alone.
//!
//! - The state made from a CPU-compiled block's parts (vendored patch 0007) equals the block's: its stored bytes, its
//!   masks bytes, an answer packed with it.
//! - A table on the stand-in follows a run of changes (blocks compiled alone, blocks prepared and served together, a
//!   block past the served ones) beside a table on the CPU: after each, the two have the same masks file, blocks
//!   (cells, masks, matrix words, stored state), answers (the stand-in's answered on the device), answers at every
//!   earlier height and past states; each block was compiled on the device and installed there, none copied
//!   from the host.
//! - A table's build on the stand-in (at a start, and when a table gains rows and is built again) has every served
//!   block compiled on the device, on threads of the build's own at the build pool's priority, and installed there,
//!   none copied from the host; the table equals one built on the CPU. A block the device does not compile (a fault, no
//!   room in the memory budget) is the CPU's, with a warning, and the build goes on; a device that compiles no block
//!   leaves the whole build to the CPU, on the build pool. A build on the main pool has four blocks compiled at once,
//!   one on the build pool one at a time.
//! - The compile runs on a thread of its own, never on a rayon worker, holds no lock of the table: a call made while a
//!   compile is held is answered.
//! - A compile that fails, meets a lost device, or has no room in the memory budget is the CPU's, with a warning; a
//!   failed install fails the table as a failed copy does, recorded before the copy ends.
//! - The probe compiles its table's block on the device and compares it with the CPU's: a device whose compile differs
//!   answers, and the CPU compiles every block.
//! - The same run of changes on the `cuda` backend, on this host's NVIDIA card, where it passed its probe: every block
//!   compiled on the card and installed there, the tables the same at every height.

mod common;
mod followed;
mod stand_in;

use common::*;
use followed::{placed_table, run_cells, run_of_changes, setup, stored, ROWS};
use ipir_native_client::wire::{down, encode};
use ipir_sp::native::{pack_blocks, packing_state_from_bytes, NativeServerRequest};
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{
    probe_device, words, DeviceAnswerBackend, Fault, BUILD_COMPILES_AT_ONCE, MATRIX_BYTES,
};
use ipir_sp_core::pools::{self, Pool};
use ipir_sp_core::probe::{Settings, Testing, CUDA};
use ipir_sp_core::{AnswerBackend, Run, Table, CPU};
use reinspiring::native::NativePreprocessed;
use stand_in::{stand_in, NAME, SCRATCH, WORKING};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const CAPACITY: usize = followed::CAPACITY;

/// A table on the CPU and one on the stand-in, from the same cells ([`followed::pair`]).
fn pair(device: &Arc<dyn AnswerBackend>, served: usize, salt: u32) -> (Table, Table) {
    followed::pair(device, NAME, served, salt)
}

/// The two tables are the same and answer `call` the same, the stand-in's on it ([`followed::assert_same`]).
fn assert_same(on_cpu: &Table, on_device: &Table, call: &[u8]) {
    followed::assert_same(on_cpu, on_device, call, NAME)
}

#[test]
fn a_state_made_from_a_cpu_compiled_blocks_parts_equals_it() {
    let setup = setup();
    let table = placed_table(&[cpu()], 2, 501);
    let view = table.view();
    let (call, _) = call_of(ROWS, 3, 500);
    let each = ipir_sp_client::profile::request_bytes(ROWS);
    let p = setup.profile();
    let (q, bits) = (p.packing().q(), p.published_mask_bits());
    for block in view.blocks() {
        let pre = block.preprocessed();
        let made = NativePreprocessed::from_two_mask_parts(
            setup.packing_setup(),
            pre.mask().to_vec(),
            pre.other_mask().unwrap().to_vec(),
            words(block).unwrap().words,
        )
        .unwrap();
        let i = block.index();
        assert!(stored(&made) == stored(pre), "block {i}: the stored state");
        let mut masks = encode(&down(made.mask(), q, bits), bits);
        masks.extend(encode(&down(made.other_mask().unwrap(), q, bits), bits));
        assert!(masks == block.masks(), "block {i}: the masks bytes");
        assert_eq!(made.matrix_storage(), pre.matrix_storage());
        assert_eq!(made.coefficient_bytes(), pre.coefficient_bytes());
        // Answers packed with each state, after the CPU's first pass over the block's cells.
        for raw in call.chunks_exact(each) {
            let read = NativeServerRequest::read(&setup, raw).unwrap();
            let query = read.prepared_query();
            let first: Vec<u64> = block
                .cells()
                .chunks_exact(ROWS)
                .map(|column| query.dot(column))
                .collect();
            let (theirs, _) = pack_blocks(&setup, &read, &first, &[pre]).unwrap();
            let (ours, _) = pack_blocks(&setup, &read, &first, &[&made]).unwrap();
            assert!(ours == theirs, "block {i}: an answer");
        }
    }
    // What the state from parts costs for one block (a 32 MiB matrix), beside the stored state's way back.
    let block = &view.blocks()[0];
    let pre = block.preprocessed();
    let (mask, other) = (pre.mask().to_vec(), pre.other_mask().unwrap().to_vec());
    let matrix = words(block).unwrap().words;
    let mut parts_ms = Vec::new();
    let mut read_ms = Vec::new();
    let bytes = stored(pre);
    for _ in 0..7 {
        let (mask, other, matrix) = (mask.clone(), other.clone(), matrix.clone());
        let start = Instant::now();
        let made =
            NativePreprocessed::from_two_mask_parts(setup.packing_setup(), mask, other, matrix)
                .unwrap();
        parts_ms.push(start.elapsed().as_secs_f64() * 1e3);
        drop(made);
        let start = Instant::now();
        let read = packing_state_from_bytes(&setup, &bytes, b"test/stored").unwrap();
        read_ms.push(start.elapsed().as_secs_f64() * 1e3);
        drop(read);
    }
    parts_ms.sort_by(f64::total_cmp);
    read_ms.sort_by(f64::total_cmp);
    eprintln!(
        "a block's state from its parts: {:.2} ms (median of 7); from its stored bytes: {:.2} ms",
        parts_ms[3], read_ms[3]
    );
}

#[test]
fn a_table_whose_blocks_are_compiled_on_a_device_equals_one_compiled_on_the_cpu() {
    let (backend, device) = stand_in(None);
    let t = run_of_changes(&device, NAME);
    // Every block, the build's two and the seven compiled since, was compiled on the device and installed from its copy
    // there: the host copied none.
    let counts = backend.compile_counts();
    assert_eq!(counts.compiled, 9, "{counts:?}");
    assert_eq!(counts.fell_back, 0);
    assert_eq!(counts.installed, 9);
    // The stand-in compiled the probe's block too.
    assert_eq!(backend.device().compiled(), 10);
    assert_eq!(backend.device().installed(), 9);
    assert_eq!(
        backend.upload_counts().blocks,
        0,
        "no block compiled on the device was copied from the host"
    );
    assert_eq!(backend.building_bytes(), 0, "every copy installed is freed");
    // The past states both tables keep, and make again, are the same bytes, and answer earlier heights the same.
    t.check_kept(514);
}

/// A table of `rows` rows and `capacity` blocks serving `served` blocks of cells from `salt`, built on `placement` by a
/// job of the build pool, as the add-on builds one; with its build's warnings.
fn built_on_the_build_pool(
    placement: Vec<Arc<dyn AnswerBackend>>,
    rows: usize,
    capacity: usize,
    served: usize,
    salt: u32,
) -> (Table, Vec<String>) {
    let cells = cells(rows, served * RING, salt);
    let received = spawn_started(Pool::Build, move || {
        Table::build_placed(rows, capacity, blocks(rows, &cells), &placement)
    });
    let (table, _) = received
        .recv_timeout(Duration::from_secs(120))
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(table.info().pool, Pool::Build);
    let warnings = table.build_warnings().to_vec();
    (table, warnings)
}

/// Spawns `work` on `pool` and returns once it starts, for the build's own time limits to start there: the tests share
/// the build pool's one thread, so a build can queue behind other tests' builds for minutes on a slow runner.
fn spawn_started<T: Send + 'static>(
    pool: Pool,
    work: impl FnOnce() -> T + Send + 'static,
) -> mpsc::Receiver<std::thread::Result<T>> {
    let (started, start) = mpsc::channel();
    let (sent, received) = mpsc::channel();
    pools::spawn_build(
        pool,
        move || {
            let _ = started.send(());
            work()
        },
        move |result| sent.send(result).unwrap(),
    )
    .unwrap();
    start
        .recv_timeout(Duration::from_secs(600))
        .expect("the build started within ten minutes");
    received
}

/// A table on the CPU of the same shape and cells.
fn on_the_cpu(rows: usize, capacity: usize, served: usize, salt: u32) -> Table {
    let cells = cells(rows, served * RING, salt);
    Table::build(rows, capacity, blocks(rows, &cells), cpu())
        .unwrap()
        .0
}

/// The two tables are the same (blocks, masks file, stored states) and answer a call of 4 the same, the device's on it.
fn same_tables(on_cpu: &Table, on_device: &Table, n: u64) {
    let (call, _) = call_of(on_cpu.rows(), 4, n);
    followed::assert_same(on_cpu, on_device, &call, NAME);
}

#[test]
fn a_table_built_on_a_device_has_every_block_compiled_and_installed_there() {
    let (backend, device) = stand_in(None);
    backend.device().take_threads();
    // A build at a start: every served block compiled on the device, on threads of the build's own (no rayon worker),
    // at the build pool's priority, and installed there; the table the CPU's.
    for (served, salt) in [(1, 601), (3, 602), (4, 603)] {
        let (counts, uploads) = (backend.compile_counts(), backend.upload_counts());
        let (on_device, warnings) =
            built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, served, salt);
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(on_device.backend(), NAME);
        let on_cpu = on_the_cpu(ROWS, CAPACITY, served, salt);
        same_tables(&on_cpu, &on_device, u64::from(salt));
        let now = backend.compile_counts();
        assert_eq!(
            (
                now.compiled - counts.compiled,
                now.fell_back - counts.fell_back,
                now.installed - counts.installed
            ),
            (served as u64, 0, served as u64),
            "{now:?}"
        );
        assert_eq!(
            backend.upload_counts(),
            uploads,
            "a block of the build was copied from the host"
        );
        assert_eq!(backend.building_bytes(), 0, "every copy installed is freed");
    }
    let build_pool = pools::status().unwrap()[1].priority.clone();
    let threads = backend.device().take_threads();
    assert_eq!(threads.len(), 1 + 3 + 4, "{threads:?}");
    for thread in &threads {
        assert_eq!(thread.name.as_deref(), Some("ipir-sp-stand-in-build"));
        assert!(
            !thread.rayon_worker,
            "a build's device compile on a rayon worker"
        );
        assert_eq!(thread.priority, build_pool, "{threads:?}");
    }
    // After a run of changes, the table built on the device answers earlier heights and keeps past states as the CPU's.
    let (counts, uploads) = (backend.compile_counts(), backend.upload_counts());
    let t = run_of_changes(&device, NAME);
    let now = backend.compile_counts();
    assert_eq!(
        (
            now.compiled - counts.compiled,
            now.installed - counts.installed
        ),
        (9, 9)
    );
    assert_eq!(backend.upload_counts(), uploads);
    t.check_kept(515);
    // A table that gains rows is built again whole (a rebuild): the same build, on the device.
    let (counts, uploads) = (backend.compile_counts(), backend.upload_counts());
    let (grown, warnings) = built_on_the_build_pool(vec![device.clone(), cpu()], 4096, 3, 2, 604);
    assert!(warnings.is_empty(), "{warnings:?}");
    let on_cpu = on_the_cpu(4096, 3, 2, 604);
    assert!(on_cpu.published_masks() == grown.published_masks());
    for (x, y) in on_cpu.view().blocks().iter().zip(grown.view().blocks()) {
        assert!(
            words(x).unwrap() == words(y).unwrap(),
            "block {}",
            x.index()
        );
    }
    let (call, _) = call_of(4096, 4, 604);
    let answered = grown.respond(&call).unwrap();
    assert_eq!(answered.backend, NAME, "{:?}", answered.warnings);
    assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert_eq!(backend.compile_counts().installed - counts.installed, 2);
    assert_eq!(backend.upload_counts(), uploads);
    // Released, the tables leave nothing on the device.
    drop((grown, t));
    assert_eq!(backend.total_device_bytes(), 0);
    assert_eq!(backend.building_bytes(), 0);
}

#[test]
fn a_build_whose_device_fails_a_block_has_that_block_compiled_on_the_cpu() {
    let (backend, device) = stand_in(None);
    // A fault of the shared layer at one block: that block is the CPU's, with the warning, the others the device's.
    backend.inject(Fault::Compile);
    let (on_device, warnings) =
        built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, 3, 611);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].starts_with("block ")
            && warnings[0].contains(
                " was compiled on the CPU: the stand-in backend did not compile it on its device (out of memory"
            ),
        "{}",
        warnings[0]
    );
    same_tables(&on_the_cpu(ROWS, CAPACITY, 3, 611), &on_device, 611);
    let counts = backend.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (2, 1, 2),
        "{counts:?}"
    );
    assert_eq!(backend.upload_counts().blocks, 1, "the CPU's block copied");
    // The device's own failure at every compile: the whole build is the CPU's, each block with its warning.
    backend.device().fail(true);
    let (on_device, warnings) =
        built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, 2, 612);
    backend.device().fail(false);
    assert_eq!(warnings.len(), 2, "{warnings:?}");
    for (block, warning) in [0, 1].iter().zip(&warnings) {
        assert_eq!(
            warning,
            &format!(
                "block {block} was compiled on the CPU: the stand-in backend did not compile it on its device (the \
                 stand-in's compile failed (a test's switch))"
            )
        );
    }
    same_tables(&on_the_cpu(ROWS, CAPACITY, 2, 612), &on_device, 612);
    assert_eq!(
        backend.building_bytes(),
        0,
        "a failed compile holds nothing"
    );
}

#[test]
fn a_build_without_room_in_the_memory_budget_is_the_cpus() {
    let resident = (ROWS * CAPACITY * RING * 2) as u64 + CAPACITY as u64 * MATRIX_BYTES;
    let block = (ROWS * RING * 2) as u64 + MATRIX_BYTES;
    // Half a compile's room: every block of the build is the CPU's, with the warning, and copied from the host.
    let (backend, device) = stand_in(Some(resident + SCRATCH + (WORKING + block) / 2));
    let (on_device, warnings) =
        built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, 3, 621);
    assert_eq!(warnings.len(), 3, "{warnings:?}");
    assert!(
        warnings
            .iter()
            .all(|w| w.contains("no room in the memory budget")),
        "{warnings:?}"
    );
    same_tables(&on_the_cpu(ROWS, CAPACITY, 3, 621), &on_device, 621);
    let counts = backend.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (0, 3, 0),
        "{counts:?}"
    );
    assert_eq!(backend.upload_counts().blocks, 3);
    assert_eq!(backend.building_bytes(), 0);
}

#[test]
fn a_build_on_the_build_pool_compiles_one_block_at_a_time_and_elsewhere_four_at_once() {
    let (backend, device) = stand_in(None);
    // A build on the main pool (a start, before anything is answered) has four blocks compiled on the device at once; a
    // build on the build pool (a rebuild while the tables answer) one at a time, giving way to the device's calls.
    for (pool, at_once, salt) in [
        (Pool::Main, BUILD_COMPILES_AT_ONCE, 641),
        (Pool::Build, 1, 642),
    ] {
        backend.device().hold(true);
        let cells = cells(ROWS, CAPACITY * RING, salt);
        let placement = vec![device.clone(), cpu()];
        let received = spawn_started(pool, move || {
            Table::build_placed(ROWS, CAPACITY, blocks(ROWS, &cells), &placement)
        });
        backend.device().wait_for_waiting(at_once);
        // Given the time, no more compiles start than that.
        std::thread::sleep(Duration::from_millis(200));
        let waiting = backend.device().waiting();
        backend.device().hold(false);
        let (table, _) = received
            .recv_timeout(Duration::from_secs(120))
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(waiting, at_once, "compiles at once on the {pool:?} pool");
        assert_eq!(table.info().pool, pool);
        assert!(table.build_warnings().is_empty());
        same_tables(
            &on_the_cpu(ROWS, CAPACITY, CAPACITY, salt),
            &table,
            u64::from(salt),
        );
    }
    assert_eq!(backend.compile_counts().compiled, 2 * CAPACITY as u64);
    assert_eq!(backend.upload_counts().blocks, 0);
}

#[test]
fn a_build_on_a_device_that_compiles_no_block_is_the_cpus_on_the_build_pool() {
    // The test switch, and a device whose compiles the probe refused: the CPU compiles every block on the build pool,
    // silently, and the build's blocks are copied from the host.
    let (backend, device) = stand_in(None);
    backend.compile_on_cpu(true);
    let (on_device, warnings) =
        built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, 2, 631);
    backend.compile_on_cpu(false);
    assert!(warnings.is_empty(), "{warnings:?}");
    same_tables(&on_the_cpu(ROWS, CAPACITY, 2, 631), &on_device, 631);
    assert_eq!(backend.compile_counts(), Default::default());
    assert_eq!(backend.upload_counts().blocks, 2);
    let settings = Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    };
    let (backend, device) = stand_in::probed(&settings);
    assert!(backend.compiles_refused().is_some());
    let (on_device, warnings) =
        built_on_the_build_pool(vec![device.clone(), cpu()], ROWS, CAPACITY, 2, 632);
    assert!(warnings.is_empty(), "{warnings:?}");
    same_tables(&on_the_cpu(ROWS, CAPACITY, 2, 632), &on_device, 632);
    assert_eq!(backend.compile_counts(), Default::default());
    assert_eq!(backend.upload_counts().blocks, 2);
    // The CPU's compiles of a build ran on the build pool: no thread of the device's own compiled.
    assert_eq!(
        backend.device().take_threads().len(),
        1,
        "the probe's alone"
    );
}

#[test]
fn a_table_whose_blocks_are_compiled_on_cuda_equals_one_compiled_on_the_cpu() {
    let Some(cuda) = device_or_skip(CUDA) else {
        return;
    };
    let device = probed().placement(Some(CUDA)).unwrap()[0].clone();
    assert_eq!(device.name(), CUDA);
    let (compiled, uploaded) = (cuda.compile_counts(), cuda.upload_counts());
    let t = run_of_changes(&device, CUDA);
    // Every block, the build's two and the seven compiled since, was compiled on the card and installed from its copy
    // there: the host copied none.
    let counts = cuda.compile_counts();
    assert_eq!(
        (
            counts.compiled - compiled.compiled,
            counts.fell_back - compiled.fell_back,
            counts.installed - compiled.installed
        ),
        (9, 0, 9),
        "{counts:?}"
    );
    assert_eq!(
        cuda.upload_counts().blocks - uploaded.blocks,
        0,
        "no block compiled on the card was copied from the host"
    );
    assert_eq!(cuda.building_bytes(), 0, "every copy installed is freed");
    t.check_kept(514);
}

#[test]
fn a_device_compile_runs_on_a_thread_of_its_own_and_never_on_a_rayon_worker() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 521);
    let on_device = Arc::new(on_device);
    for t in [&on_cpu, &*on_device] {
        t.write(3, 10, &run_cells(20, 9)).unwrap();
    }
    // The table's block work, queued as the add-on queues it.
    let job = on_device.begin_compile(0).unwrap();
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    on_device.queue_block_work(move || {
        let name = std::thread::current().name().map(str::to_string);
        let worker = rayon::current_thread_index().is_some();
        sent.send((name, worker, table.compile_aside(job))).unwrap();
    });
    let (name, worker, aside) = received.recv_timeout(Duration::from_secs(120)).unwrap();
    assert_eq!(name.as_deref(), Some("ipir-sp-stand-in-compile"));
    assert!(!worker, "a device compile on a rayon worker");
    let put = on_device.put_compiled(aside.unwrap()).unwrap();
    assert!(put.warnings.is_empty(), "{:?}", put.warnings);
    // The build's two blocks and this one.
    assert_eq!(backend.compile_counts().compiled, 3);
    on_cpu.compile_block(0).unwrap();
    let (call, _) = call_of(ROWS, 3, 520);
    assert_same(&on_cpu, &on_device, &call);
    // On a rayon worker the CPU compiles, and says nothing.
    for t in [&on_cpu, &*on_device] {
        t.write(4, RING + 10, &run_cells(20, 10)).unwrap();
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(2)
        .build()
        .unwrap();
    let done = pool.install(|| on_device.compile_block(1)).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(
        backend.compile_counts().compiled,
        3,
        "compiled on the device from a rayon worker"
    );
    on_cpu.compile_block(1).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    // With the switch that forces the CPU's compile, the block work runs in the pool, and the CPU compiles.
    backend.compile_on_cpu(true);
    for t in [&on_cpu, &*on_device] {
        t.write(5, 30, &run_cells(20, 11)).unwrap();
    }
    let job = on_device.begin_compile(0).unwrap();
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    on_device.queue_block_work(move || {
        let worker = rayon::current_thread_index().is_some();
        sent.send((worker, table.compile_aside(job))).unwrap();
    });
    let (worker, aside) = received.recv_timeout(Duration::from_secs(120)).unwrap();
    assert!(worker, "the CPU's compile runs in the pool");
    let put = on_device.put_compiled(aside.unwrap()).unwrap();
    assert!(put.warnings.is_empty(), "{:?}", put.warnings);
    on_cpu.compile_block(0).unwrap();
    let counts = backend.compile_counts();
    assert_eq!((counts.compiled, counts.fell_back), (3, 0), "{counts:?}");
    assert_same(&on_cpu, &on_device, &call);
    backend.compile_on_cpu(false);
}

#[test]
fn a_call_made_while_a_block_is_compiled_on_the_device_is_answered() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 531);
    let on_device = Arc::new(on_device);
    let (call, _) = call_of(ROWS, 4, 530);
    let before = on_cpu.respond(&call).unwrap().bytes;
    let generation = on_device.generation();
    backend.device().hold(true);
    for t in [&on_cpu, &*on_device] {
        t.write(8, RING + 5, &run_cells(30, 12)).unwrap();
    }
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || table.compile_block(1));
    backend.device().wait_for_waiting(1);
    // The compile waits on the device, holding no lock of the table: a call made now is answered, on the device, with
    // the blocks served before the compile.
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    let call_now = call.clone();
    std::thread::spawn(move || sent.send(table.respond(&call_now)).unwrap());
    let answered = received.recv_timeout(Duration::from_secs(60));
    backend.device().hold(false);
    let answered = answered
        .expect("a call made during a compile waited for it")
        .unwrap();
    assert_eq!(answered.backend, NAME);
    assert_eq!(answered.generation, generation);
    assert!(answered.bytes == before, "the answers before the compile");
    let done = compiling.join().unwrap().unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(done.generation, generation + 1);
    on_cpu.compile_block(1).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    // The build's two blocks and this one.
    assert_eq!(backend.compile_counts().compiled, 3);
}

#[test]
fn a_failed_compile_is_compiled_on_the_cpu_with_a_warning() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 541);
    let (call, _) = call_of(ROWS, 3, 540);
    // A fault of the shared layer: the device refuses the compile's buffers.
    backend.inject(Fault::Compile);
    for t in [&on_cpu, &on_device] {
        t.write(1, 2, &run_cells(10, 13)).unwrap();
    }
    let done = on_device.compile_block(0).unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].starts_with(
            "block 0 was compiled on the CPU: the stand-in backend did not compile it on its device (out of memory"
        ),
        "{}",
        done.warnings[0]
    );
    on_cpu.compile_block(0).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    assert_eq!(
        backend.upload_counts().blocks,
        1,
        "the block compiled on the CPU is copied from the host"
    );
    // The device's own failure, met by a prepared block: said when the set is served.
    backend.device().fail(true);
    let runs = run_cells(25, 14);
    let run = [Run {
        row: 6,
        col: RING + 40,
        cells: &runs,
    }];
    let ids: Vec<u64> = [&on_cpu, &on_device]
        .iter()
        .map(|t| t.prepare_block(1, None, &run).unwrap().id)
        .collect();
    on_cpu.serve(&ids[..1]).unwrap();
    let set = on_device.serve(&ids[1..]).unwrap();
    backend.device().fail(false);
    assert_eq!(set.warnings.len(), 1, "{:?}", set.warnings);
    assert!(
        set.warnings[0].ends_with("(the stand-in's compile failed (a test's switch))"),
        "{}",
        set.warnings[0]
    );
    assert_same(&on_cpu, &on_device, &call);
    // The build's two blocks compiled on the device and installed; the two compiled since fell back.
    let counts = backend.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (2, 2, 2),
        "{counts:?}"
    );
    assert_eq!(
        backend.building_bytes(),
        0,
        "a failed compile holds nothing"
    );
}

#[test]
fn a_device_lost_during_a_compile_leaves_the_block_to_the_cpu() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 551);
    let on_device = Arc::new(on_device);
    let (call, _) = call_of(ROWS, 3, 550);
    backend.device().hold(true);
    for t in [&on_cpu, &*on_device] {
        t.write(2, 50, &run_cells(16, 15)).unwrap();
    }
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || table.compile_block(0));
    backend.device().wait_for_waiting(1);
    assert!(DeviceAnswerBackend::lose(&*backend));
    backend.device().hold(false);
    let done = compiling.join().unwrap().unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].contains("the stand-in device was lost"),
        "{}",
        done.warnings[0]
    );
    on_cpu.compile_block(0).unwrap();
    // The next call finds the device lost: the CPU answers, with the CPU's bytes, from then on.
    let answered = on_device.respond(&call).unwrap();
    assert_eq!(answered.backend, CPU);
    assert!(!answered.warnings.is_empty());
    assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert_eq!(on_device.info().backend, CPU);
    // A table on the CPU asks no device: the next compile is the CPU's, silently.
    for t in [&on_cpu, &*on_device] {
        t.write(2, RING + 50, &run_cells(16, 16)).unwrap();
    }
    assert!(on_device.compile_block(1).unwrap().warnings.is_empty());
    on_cpu.compile_block(1).unwrap();
    assert!(on_device.respond(&call).unwrap().bytes == on_cpu.respond(&call).unwrap().bytes);
    assert!(on_device.published_masks() == on_cpu.published_masks());
}

#[test]
fn a_compile_with_no_room_in_the_budget_is_the_cpus() {
    let resident = (ROWS * CAPACITY * RING * 2) as u64 + CAPACITY as u64 * MATRIX_BYTES;
    let block = (ROWS * RING * 2) as u64 + MATRIX_BYTES;
    let build = WORKING + block;
    let (call, _) = call_of(ROWS, 3, 560);
    // Half a compile's room: every compile is the CPU's.
    {
        let (backend, device) = stand_in(Some(resident + SCRATCH + build / 2));
        let (on_cpu, on_device) = pair(&device, 2, 561);
        for t in [&on_cpu, &on_device] {
            t.write(1, 2, &run_cells(10, 17)).unwrap();
        }
        let done = on_device.compile_block(0).unwrap();
        assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
        assert!(
            done.warnings[0].contains("no room in the memory budget"),
            "{}",
            done.warnings[0]
        );
        on_cpu.compile_block(0).unwrap();
        assert_same(&on_cpu, &on_device, &call);
        // The build's two blocks fell back too.
        assert_eq!(backend.compile_counts().fell_back, 3);
        assert_eq!(backend.building_bytes(), 0);
    }
    // Room for one compile: its block's bytes stay counted until the block is installed, so a second compile before
    // then has no room; once a call brings the device up to date, the room is back.
    {
        let (backend, device) = stand_in(Some(resident + SCRATCH + build));
        let (on_cpu, on_device) = pair(&device, 2, 562);
        // The build's blocks are on the device now (`pair` made a call): its compiles hold nothing of the budget.
        assert_eq!(backend.building_bytes(), 0);
        let base = backend.compile_counts();
        backend.hold_uploads(true);
        for t in [&on_cpu, &on_device] {
            t.write(1, 2, &run_cells(10, 18)).unwrap();
            t.write(1, RING + 2, &run_cells(10, 19)).unwrap();
        }
        assert!(on_device.compile_block(0).unwrap().warnings.is_empty());
        assert_eq!(
            backend.building_bytes(),
            block,
            "the block's copy, not installed yet"
        );
        let second = on_device.compile_block(1).unwrap();
        assert_eq!(second.warnings.len(), 1, "{:?}", second.warnings);
        assert!(
            second.warnings[0].contains("no room in the memory budget"),
            "{}",
            second.warnings[0]
        );
        on_cpu.compile_block(0).unwrap();
        on_cpu.compile_block(1).unwrap();
        // The call installs block 0 from its copy and copies block 1 from the host.
        assert_same(&on_cpu, &on_device, &call);
        backend.hold_uploads(false);
        assert_eq!(backend.building_bytes(), 0);
        let counts = backend.compile_counts();
        assert_eq!(
            (
                counts.compiled - base.compiled,
                counts.fell_back - base.fell_back,
                counts.installed - base.installed
            ),
            (1, 1, 1),
            "{counts:?}"
        );
        for t in [&on_cpu, &on_device] {
            t.write(1, 3, &run_cells(10, 20)).unwrap();
        }
        assert!(
            on_device.compile_block(0).unwrap().warnings.is_empty(),
            "the room is back"
        );
        on_cpu.compile_block(0).unwrap();
        assert_same(&on_cpu, &on_device, &call);
    }
}

#[test]
fn a_call_made_as_a_failed_install_ends_is_answered_by_the_cpu() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 571);
    let (call, _) = call_of(ROWS, 4, 570);
    assert_eq!(on_device.respond(&call).unwrap().backend, NAME);
    // The block is compiled on the device; the copying thread's install of it fails, the copy ends, and the thread
    // waits before it goes on: a call made then finds the step not on the device and no copy under way.
    backend.device().fail_installs(true);
    backend.hold_ended_copies(true);
    for t in [&on_cpu, &on_device] {
        t.write(0, 0, &run_cells(64, 21)).unwrap();
    }
    assert!(on_device.compile_block(0).unwrap().warnings.is_empty());
    on_cpu.compile_block(0).unwrap();
    let started = Instant::now();
    while backend.ended_copies_waiting() == 0 && started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(1));
    }
    let waiting = backend.ended_copies_waiting();
    let answers = on_device.respond(&call);
    backend.hold_ended_copies(false);
    backend.device().fail_installs(false);
    assert_eq!(waiting, 1, "the copying thread ended its copy");
    let answers = answers.unwrap();
    assert_eq!(
        answers.backend, CPU,
        "a call made after the step's install failed was answered on the device"
    );
    assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
    assert!(
        answers.warnings[0].contains("the stand-in's install failed"),
        "{}",
        answers.warnings[0]
    );
    assert!(answers.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert_eq!(on_device.info().backend, CPU);
    // The table is released from the device: the copy it held there is freed with it.
    let started = Instant::now();
    while backend.building_bytes() != 0 && started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(backend.building_bytes(), 0);
}

#[test]
fn a_device_whose_compile_differs_from_the_cpus_at_the_probe_compiles_no_block() {
    // The probe compiles its table's block on the device and compares it with the CPU's compile.
    let outcome = probe_device::<stand_in::StandIn>(&Settings::default());
    assert!(outcome.result.is_ok());
    assert_eq!(outcome.compiles_refused, None);
    // With every compile one word off, the probe refuses the device's compiles: the backend answers, the CPU compiles
    // every block, and nothing is said at each block (the probe said it once).
    let settings = Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    };
    let outcome = probe_device::<stand_in::StandIn>(&settings);
    assert_eq!(
        outcome.compiles_refused.as_deref(),
        Some("its compile of the probe's block differs from the CPU's (the compiled matrix)")
    );
    let (backend, device) = stand_in::probed(&settings);
    assert_eq!(
        backend.compiles_refused().as_deref(),
        Some("its compile of the probe's block differs from the CPU's (the compiled matrix)")
    );
    let (on_cpu, on_device) = pair(&device, 2, 581);
    assert!(!device.compiles(on_device.number()));
    for t in [&on_cpu, &on_device] {
        t.write(1, 2, &run_cells(10, 22)).unwrap();
    }
    let done = on_device.compile_block(0).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    on_cpu.compile_block(0).unwrap();
    let (call, _) = call_of(ROWS, 3, 580);
    assert_same(&on_cpu, &on_device, &call);
    let counts = backend.compile_counts();
    assert_eq!((counts.compiled, counts.fell_back), (0, 0), "{counts:?}");
    assert_eq!(
        backend.upload_counts().blocks,
        3,
        "the block the CPU compiled is copied"
    );
}
