//! The server's N-API add-on: `ipir-sp-core`'s tables for Node. The typed layer over it is
//! `src/private-sync/ipir-sp/` in the repository; `../build.sh native` builds this crate and places the library at
//! `ipir-sp-server.node` beside its manifest.
//!
//! Tables live in a registry by an integer handle; `release` removes one (an answer in flight keeps its table until it
//! ends). Nothing heavy runs on the JavaScript thread, which only copies the bytes it is given. The work runs on two
//! pools of threads (`ipir_sp_core::pools`, `pools()`): the main pool, rayon's global pool sized to the cores, and the
//! build pool, a quarter of the cores at a lower priority, made at its first use:
//!
//! - **Every array a call is given is read during the call only.** `build`, `addBuildCells`, `prepareBlock`, `write`
//!   and `respond` copy what they need from their arrays before they return, so the caller may change, reuse or
//!   detach an array once the call has returned. One call copies at most [`COPY_LIMIT_CELLS`] cells (256 MiB): a
//!   larger table is built block by block (`beginBuild`, `addBuildCells` with one or more blocks at a time,
//!   `endBuild`).
//! - `build` and `endBuild` run on the build pool, or on the main pool when their options ask for it, one after another
//!   on each pool in the order they were called, and settle their promise from there, so no libuv thread waits on
//!   them;
//! - `compileBlock` and `prepareBlock` take the block's cells when they are called, compile on the main pool, one
//!   after another for one table (another table's beside them), and settle their promise from there. `compileBlock`
//!   puts its block in place in the step that settles its promise, on the JavaScript thread: code that runs before
//!   that step sees the old block, code after it the new one;
//! - `respond` checks the call's length and count and takes the table's served blocks when it is called, then answers
//!   on the main pool and settles its promise from there, so no libuv thread waits on an answer. Answers in flight are
//!   bounded per process (`configureAnswers`, 64 by default): above the bound a call is refused at once with `[busy]`;
//! - `serveBlocks` serves prepared blocks together, at once, on the calling thread (it only swaps them in under the
//!   table's lock), and hands back the blocks it replaced as past blocks (below);
//! - `probe` probes the answer backends of the setting on a thread of its own, once a process; a table built later is
//!   placed on the backend it picked (`ipir_sp_core::Backends`). A call to a table on a GPU is answered on one of the
//!   add-on's threads for device calls ([`DEVICE_THREADS`] of them, none a worker of rayon's pool), which waits while
//!   the device works; a call to a table on the CPU is answered on rayon's pool. So no worker of the pool waits for a
//!   device.
//!
//! **Answers at earlier heights.** `prepareBlock` gives the cells each run replaced; `serveBlocks` registers each block
//! it replaced as a past block, by handle: its masks, and its compiled state as it was served (not its cells).
//! `letGoPast` lets the state go from memory, `pastInfo` says whether it is there, `releasePast` frees the block.
//! `respondPast` answers a call as a table was at an earlier height: the blocks it served then, the cells written
//! since with their values then, and for each block that changed since, the past block valid then. It takes the
//! table's served blocks and the past blocks' states when it is called, so an answer that started is finished whatever
//! is let go or released meanwhile. A state that was let go is made again from those cells, once for the answers that
//! need it meanwhile, on a thread of its own at the build pool's priority, and stays in memory after. At most
//! `pools().past.most` calls make states at a time in the process: a call past that is refused at once with
//! `[past-busy]`, after its requests are checked. No worker of rayon's pool makes a state or waits for one. It answers
//! on the CPU, whatever backend answers the table's calls: a table keeps every served block's cells and compiled state
//! on the host.
//! The add-on knows nothing of heights or windows: the caller says all of them.
//!
//! Every change of what a table's answers see raises its generation: `respond`, `masks` and `publishedMasks` say the
//! generation they were made or read at, and `compileBlock` and `serveBlocks` the one they made, so that a caller
//! pairs an answer with the masks that decode it.
//!
//! An error's message starts with its kind in brackets: `[refused]` (a request the scheme refuses: nothing was
//! answered), `[busy]` (too many answers in flight: nothing was answered, call again later), `[past-busy]` (too many
//! calls making the states of earlier heights: likewise), `[invalid]` (a use the table does not allow, a released
//! handle), `[failed]` (the code failed) or `[unavailable]` (no answer backend of
//! the setting can serve). Every call catches a panic and reports it as `[failed]` instead of ending the process.

use ipir_sp_client::profile;
use ipir_sp_core::pools::{self, Pool, PoolStatus, Witness};
use ipir_sp_core::probe::Testing;
use ipir_sp_core::{
    Backends, CellBefore, Error as CoreError, PastBlock, Run, Settings, Table, BLOCK_MASKS_BYTES,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

mod hold;

/// The add-on's interface version: the TypeScript layer refuses an add-on of another version. Raised with every change
/// of the exports or of what they do.
const ABI: u32 = 10;

/// Run when the add-on is loaded, before it queues any work: reads the main pool's size and its threads' priority while
/// the pool is idle, so that `pools()` never waits for the pool's threads, and makes, on the JavaScript thread, the
/// thread that starts the GPU's copy threads at the process's priority.
#[napi(module_exports)]
pub fn read_pools_when_loaded(_exports: Object) -> Result<()> {
    pools::read_main_pool();
    pools::make_thread_starter();
    Ok(())
}

/// The most cells one call copies from the JavaScript thread: 2^27, 256 MiB (two column blocks at 32,768 rows).
pub const COPY_LIMIT_CELLS: usize = 1 << 27;

/// A table in the registry, and the bytes reported to V8 for it when it was registered.
struct Entry {
    table: Arc<Table>,
    bytes: i64,
}

static TABLES: Mutex<BTreeMap<u32, Entry>> = Mutex::new(BTreeMap::new());
static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);

/// Builds given block by block (`beginBuild`), by handle, until `endBuild` or `discardBuild`.
static BUILDERS: Mutex<BTreeMap<u32, Builder>> = Mutex::new(BTreeMap::new());
static NEXT_BUILDER: AtomicU32 = AtomicU32::new(1);

/// The process's answer backends: not probed, being probed, or probed. The lock is held only to read and to change
/// this, never for a probe's length, so nothing that takes it waits for a probe but [`wait_probed`].
enum Probed {
    Not,
    /// A probe runs with `settings`; `before` is what was probed before it (a test's second probe).
    Probing {
        settings: Settings,
        before: Option<Arc<Backends>>,
    },
    Done(Arc<Backends>),
}

static BACKENDS: Mutex<Probed> = Mutex::new(Probed::Not);
/// Signalled when a probe ends.
static PROBE_ENDED: Condvar = Condvar::new();

fn probed_state() -> MutexGuard<'static, Probed> {
    BACKENDS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn tables() -> MutexGuard<'static, BTreeMap<u32, Entry>> {
    TABLES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn builders() -> MutexGuard<'static, BTreeMap<u32, Builder>> {
    BUILDERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn kind_error(kind: &str, message: impl std::fmt::Display) -> Error {
    Error::from_reason(format!("[{kind}] {message}"))
}

fn core_error(error: CoreError) -> Error {
    kind_error(error.kind().name(), error.message())
}

fn invalid(message: impl std::fmt::Display) -> Error {
    kind_error("invalid", message)
}

/// Runs `body`, turning a panic into a `[failed]` error.
fn guarded<T>(what: &str, body: impl FnOnce() -> std::result::Result<T, CoreError>) -> Result<T> {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(result) => result.map_err(core_error),
        Err(_) => Err(kind_error("failed", format!("the IPIR+SP {what} panicked"))),
    }
}

fn table(handle: u32) -> Result<Arc<Table>> {
    tables()
        .get(&handle)
        .map(|entry| entry.table.clone())
        .ok_or_else(|| {
            invalid(format!(
                "no IPIR+SP table has handle {handle}: it was released, or never built"
            ))
        })
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1e3
}

/// The setting a later probe or load named, refused when it is not the one the process's backends were probed with.
fn another_setting(probed: &Settings) -> CoreError {
    CoreError::new(
        ipir_sp_core::ErrorKind::Invalid,
        format!(
            "the answer backends of this process were probed already with the setting {} and the memory budget {:?}: \
             one process has one setting",
            probed
                .order()
                .map(|order| order.join(","))
                .unwrap_or_default(),
            probed.memory_budget
        ),
    )
}

/// The probe to run for `settings` (the default setting when `None`), claimed: `None` when the process's backends were
/// probed already, or a probe runs, with the same setting (another one is refused). `again` (tests only) claims a new
/// probe whatever was probed, after a probe that runs. Never waits but with `again`.
fn claim_probe(
    settings: Option<Settings>,
    again: bool,
) -> std::result::Result<Option<Settings>, CoreError> {
    let mut state = probed_state();
    loop {
        let probed_with = match &*state {
            Probed::Probing { .. } if again => {
                state = PROBE_ENDED
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                continue;
            }
            Probed::Probing { settings, .. } => settings,
            Probed::Done(backends) if !again => backends.settings(),
            _ => break,
        };
        return match &settings {
            Some(settings) if !settings.is_same(probed_with) => Err(another_setting(probed_with)),
            _ => Ok(None),
        };
    }
    let settings = settings.unwrap_or_default();
    let before = match std::mem::replace(&mut *state, Probed::Not) {
        Probed::Done(backends) => Some(backends),
        _ => None,
    };
    *state = Probed::Probing {
        settings: settings.clone(),
        before,
    };
    Ok(Some(settings))
}

/// Runs a probe [`claim_probe`] claimed, on the calling thread with its parallel work on a pool of its own, keeps its
/// result (or what was there before, when it fails), and wakes those waiting for it.
fn run_probe(settings: Settings) -> std::result::Result<Arc<Backends>, CoreError> {
    hold::point(hold::Work::Probe);
    // A pool of its own: a worker of the main or the build pool that waited inside the probe's parallel work could take
    // up a build that waits for this very probe.
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    let probed = catch_unwind(AssertUnwindSafe(|| {
        match rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|index| format!("ipir-sp-probe-{index}"))
            .build()
        {
            Ok(pool) => pool.install(|| Backends::probe(settings)),
            Err(_) => Backends::probe(settings),
        }
    }))
    .unwrap_or_else(|_| {
        Err(CoreError::new(
            ipir_sp_core::ErrorKind::Failed,
            "the IPIR+SP probe panicked",
        ))
    })
    .map(Arc::new);
    let mut state = probed_state();
    let before = match std::mem::replace(&mut *state, Probed::Not) {
        Probed::Probing { before, .. } => before,
        Probed::Done(backends) => Some(backends),
        Probed::Not => None,
    };
    *state = match (&probed, before) {
        (Ok(backends), _) => Probed::Done(backends.clone()),
        (Err(_), Some(before)) => Probed::Done(before),
        (Err(_), None) => Probed::Not,
    };
    drop(state);
    PROBE_ENDED.notify_all();
    probed
}

/// Starts the probe `claimed` names, if any, on a thread of its own started here (at the calling thread's priority:
/// the JavaScript thread's), and settles `then` with the process's backends once probed.
fn probe_in_background(
    claimed: Option<Settings>,
    then: impl FnOnce(std::result::Result<Arc<Backends>, CoreError>) + Send + 'static,
) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("ipir-sp-probe".to_string())
        .spawn(move || {
            let backends = match claimed {
                Some(settings) => run_probe(settings),
                None => wait_probed(),
            };
            then(backends)
        })
        .map(drop)
}

/// The process's backends once probed: waits for a probe that runs. Refused when none ran (a first probe failed).
fn wait_probed() -> std::result::Result<Arc<Backends>, CoreError> {
    let mut state = probed_state();
    loop {
        match &*state {
            Probed::Probing { .. } => {
                state = PROBE_ENDED
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
            }
            Probed::Done(backends) => return Ok(backends.clone()),
            Probed::Not => {
                return Err(CoreError::new(
                    ipir_sp_core::ErrorKind::Failed,
                    "the answer backends of this process were not probed: the probe failed",
                ))
            }
        }
    }
}

/// The process's backends as they are now, without waiting: during a probe, those before it, if any.
fn current_backends() -> Option<Arc<Backends>> {
    match &*probed_state() {
        Probed::Done(backends) => Some(backends.clone()),
        Probed::Probing { before, .. } => before.clone(),
        Probed::Not => None,
    }
}

/// How the answer backends of this process are chosen (`probe`).
#[napi(object)]
pub struct ProbeSettings {
    /// The backends to try, in order (`cuda`, `metal`, `wgpu`, `cpu`); `cuda,metal,wgpu,cpu` by default. A known name
    /// this add-on does not build (`cuda` without its feature, `metal` off macOS) is probed as `not-built`.
    pub backends: Option<Vec<String>>,
    /// Bytes the add-on may hold on a device for its tables, each with one call's scratch.
    pub memory_budget: Option<f64>,
    /// Time each call on the device (the timing code only).
    pub timing: Option<bool>,
    /// Switches for tests only.
    pub testing: Option<ProbeTesting>,
}

/// Switches that make a device's failures happen on any machine. For tests only.
#[napi(object)]
pub struct ProbeTesting {
    pub no_adapter: Option<bool>,
    pub allow_software: Option<bool>,
    pub kernel_fault: Option<bool>,
    pub chunk_bytes: Option<f64>,
    /// The device opened with its buffers limited to this many bytes, so that it refuses buffers the code asks for.
    pub device_buffer_bytes: Option<f64>,
}

fn bytes_setting(value: f64, what: &str) -> Result<u64> {
    if value.fract() != 0.0 || !(1.0..=9.007_199_254_740_991e15).contains(&value) {
        return Err(invalid(format!(
            "{what} is a whole number of bytes above 0, got {value}"
        )));
    }
    Ok(value as u64)
}

fn settings_of(settings: ProbeSettings) -> Result<Settings> {
    let testing = settings.testing.unwrap_or(ProbeTesting {
        no_adapter: None,
        allow_software: None,
        kernel_fault: None,
        chunk_bytes: None,
        device_buffer_bytes: None,
    });
    Ok(Settings {
        order: settings.backends,
        memory_budget: settings
            .memory_budget
            .map(|b| bytes_setting(b, "a memory budget"))
            .transpose()?,
        timing: settings.timing.unwrap_or(false),
        testing: Testing {
            no_adapter: testing.no_adapter.unwrap_or(false),
            allow_software: testing.allow_software.unwrap_or(false),
            kernel_fault: testing.kernel_fault.unwrap_or(false),
            chunk_bytes: testing
                .chunk_bytes
                .map(|b| bytes_setting(b, "a chunk size"))
                .transpose()?,
            device_buffer_bytes: testing
                .device_buffer_bytes
                .map(|b| bytes_setting(b, "a device's buffer limit"))
                .transpose()?,
        },
    })
}

/// A device's limits.
#[napi(object)]
pub struct DeviceLimits {
    pub max_buffer_size: f64,
    pub max_storage_buffer_binding_size: f64,
    pub timestamps: bool,
}

/// One backend after the probe.
#[napi(object)]
pub struct BackendReport {
    pub name: String,
    /// `picked`, `usable`, `failed`, `not-built`, `not-listed` or `lost`.
    pub state: String,
    pub reason: Option<String>,
    pub adapter: Option<String>,
    pub limits: Option<DeviceLimits>,
    pub probe_ms: Option<f64>,
}

/// What the probe found, with the bytes the process's tables hold on devices now.
#[napi(object)]
pub struct BackendsReport {
    pub order: Vec<String>,
    /// The process's backend; none when no backend of the setting passed (then no table can be built).
    pub picked: Option<String>,
    pub memory_budget: Option<f64>,
    pub backends: Vec<BackendReport>,
    /// What an operator should read, one line each.
    pub log: Vec<String>,
    /// The lines of `log` that are warnings.
    pub warnings: Vec<String>,
    pub device_bytes: f64,
}

fn report_of(backends: &Backends) -> BackendsReport {
    let report = &backends.report_now();
    BackendsReport {
        order: report.order.clone(),
        picked: report.picked.clone(),
        memory_budget: report.memory_budget.map(|b| b as f64),
        backends: report
            .backends
            .iter()
            .map(|b| BackendReport {
                name: b.name.clone(),
                state: b.state.name().to_string(),
                reason: b.reason.clone(),
                adapter: b.adapter.clone(),
                limits: b.limits.map(|l| DeviceLimits {
                    max_buffer_size: l.max_buffer_size as f64,
                    max_storage_buffer_binding_size: l.max_storage_buffer_binding_size as f64,
                    timestamps: l.timestamps,
                }),
                probe_ms: b.probe_ms,
            })
            .collect(),
        log: report.log.clone(),
        warnings: report.warnings.clone(),
        device_bytes: backends.device_bytes() as f64,
    }
}

type Settle<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;

/// Probes `settings`' answer backends on a thread of its own, unless this process probed them already or a probe of the
/// same setting runs, and resolves to the report. The first probe of a process sets its settings; a later call with
/// other settings is refused (`[invalid]`), whether its setting names the default list or leaves it out. A probe where
/// no backend passed resolves too (`picked` absent); building a table then fails. The probe is claimed when this is
/// called, so a build called right after waits for it.
#[napi(ts_return_type = "Promise<BackendsReport>")]
pub fn probe<'env>(env: &'env Env, settings: Option<ProbeSettings>) -> Result<Object<'env>> {
    let settings = settings.map(settings_of).transpose()?;
    let (deferred, promise) = env.create_deferred::<BackendsReport, Settle<BackendsReport>>()?;
    match claim_probe(settings, false) {
        Err(error) => deferred.reject(core_error(error)),
        Ok(claimed) => settle_probe(claimed, deferred)?,
    }
    Ok(promise)
}

/// For tests only: probes again with `settings`, replacing the process's backends once a probe that runs has ended;
/// tables built before keep theirs.
#[doc(hidden)]
#[napi(ts_return_type = "Promise<BackendsReport>")]
pub fn probe_again<'env>(env: &'env Env, settings: Option<ProbeSettings>) -> Result<Object<'env>> {
    let settings = settings.map(settings_of).transpose()?;
    let (deferred, promise) = env.create_deferred::<BackendsReport, Settle<BackendsReport>>()?;
    std::thread::Builder::new()
        .name("ipir-sp-probe".to_string())
        .spawn(move || match claim_probe(settings, true) {
            Err(error) => deferred.reject(core_error(error)),
            Ok(claimed) => {
                let backends = claimed.map_or_else(wait_probed, run_probe);
                resolve_report(deferred, backends)
            }
        })
        .map_err(|e| kind_error("failed", format!("the probe's thread did not start: {e}")))?;
    Ok(promise)
}

type ProbeDeferred = napi::JsDeferred<BackendsReport, Settle<BackendsReport>>;

fn resolve_report(
    deferred: ProbeDeferred,
    backends: std::result::Result<Arc<Backends>, CoreError>,
) {
    match backends {
        Ok(backends) => {
            let report = report_of(&backends);
            deferred.resolve(Box::new(move |_env| Ok(report)))
        }
        Err(error) => deferred.reject(core_error(error)),
    }
}

/// Runs the probe `claimed` names, or waits for the one that runs, on a thread of its own, and settles `deferred` with
/// the report.
fn settle_probe(claimed: Option<Settings>, deferred: ProbeDeferred) -> Result<()> {
    probe_in_background(claimed, move |backends| resolve_report(deferred, backends))
        .map_err(|e| kind_error("failed", format!("the probe's thread did not start: {e}")))
}

/// The probe's report, with the bytes held on devices now; null before the process probed. It never waits: during a
/// probe it reports what was probed before, or null.
#[napi]
pub fn backends() -> Option<BackendsReport> {
    current_backends().as_deref().map(report_of)
}

/// For tests only: the next failure of `kind` (`open`, `set-block`, `call`) on the process's device backend (the first
/// of the setting that passed its probe: `cuda`, `metal` or `wgpu`, the picked one when a device is picked) happens as
/// an allocation the device refused; `lose` loses that device, as a driver reset loses it (for the rest of the
/// process). False when the process has no device backend.
#[doc(hidden)]
#[napi]
pub fn inject_fault(kind: String) -> Result<bool> {
    use ipir_sp_core::device::Fault;
    let fault = match kind.as_str() {
        "open" => Some(Fault::Open),
        "set-block" => Some(Fault::SetBlock),
        "call" => Some(Fault::Call),
        "lose" => None,
        _ => {
            return Err(invalid(format!(
                "no fault {kind:?}: open, set-block, call or lose"
            )))
        }
    };
    let held = current_backends();
    Ok(match held.as_ref().and_then(|b| b.devices().next()) {
        Some(device) => match fault {
            Some(fault) => {
                device.inject(fault);
                true
            }
            None => device.lose(),
        },
        None => false,
    })
}

/// The copies of tables' steps to the GPU, for tests only.
#[doc(hidden)]
#[napi(object)]
pub struct TestUploads {
    /// Whether the thread that copies tables' steps to the GPU is held.
    pub held: bool,
    /// Times blocks were copied since the process's backends were probed: each copies every block set since the last.
    pub copies: f64,
    /// Submissions those copies made.
    pub submissions: f64,
    /// Blocks copied.
    pub blocks: f64,
    /// Calls queued for the GPU that the CPU answered on a thread for device calls, in this process.
    pub cpu_answers_on_device_threads: f64,
    /// Blocks compiled on the GPU (a backend that compiles there), which reach it by an install, not a copy.
    pub compiled: f64,
    /// Blocks put in place on the GPU from their compile's copy there.
    pub installed: f64,
    /// Submissions those installs made.
    pub install_submissions: f64,
}

/// For tests only: holds the thread that copies tables' steps to the GPU (`hold` true), so the GPU keeps the blocks it
/// has until a call copies them itself, or lets it go (false); then gives the copies made. On the process's device
/// backend, as `inject_fault`; null when the process has none.
#[doc(hidden)]
#[napi]
pub fn test_uploads(hold: Option<bool>) -> Option<TestUploads> {
    let held = current_backends();
    let device = held.as_ref().and_then(|b| b.devices().next())?;
    if let Some(hold) = hold {
        device.hold_uploads(hold);
    }
    let counts = device.upload_counts();
    let compiles = device.compile_counts();
    Some(TestUploads {
        held: device.uploads_held(),
        copies: counts.copies as f64,
        submissions: counts.submissions as f64,
        blocks: counts.blocks as f64,
        cpu_answers_on_device_threads: CPU_ANSWERS_ON_DEVICE_THREADS.load(Ordering::SeqCst) as f64,
        compiled: compiles.compiled as f64,
        installed: compiles.installed as f64,
        install_submissions: compiles.submissions as f64,
    })
}

/// What this add-on is.
#[napi(object)]
pub struct About {
    /// The interface version.
    pub abi: u32,
    /// The crate's version.
    pub version: String,
    /// The Cargo features it was built with (`fast-block-compile`, `cuda` with `cuda-13` or `cuda-12`, `metal`,
    /// `wgpu`); `metal` only where it builds something, on macOS.
    pub features: Vec<String>,
    /// The answer backends it has, in the order a server tries them (`cuda`, `metal`, `wgpu`, `cpu`).
    pub backends: Vec<String>,
    /// The answer backends a setting may name, in the default order (`cuda`, `metal`, `wgpu`, `cpu`).
    pub known: Vec<String>,
}

#[napi]
pub fn about() -> About {
    let mut features = Vec::new();
    if cfg!(feature = "fast-block-compile") {
        features.push("fast-block-compile".to_string());
    }
    if cfg!(feature = "cuda") {
        features.push("cuda".to_string());
    }
    if cfg!(feature = "cuda-13") {
        features.push("cuda-13".to_string());
    }
    if cfg!(feature = "cuda-12") {
        features.push("cuda-12".to_string());
    }
    if cfg!(all(feature = "metal", target_os = "macos")) {
        features.push("metal".to_string());
    }
    if cfg!(feature = "wgpu") {
        features.push("wgpu".to_string());
    }
    About {
        abi: ABI,
        version: env!("CARGO_PKG_VERSION").to_string(),
        features,
        backends: ipir_sp_core::backends()
            .into_iter()
            .map(String::from)
            .collect(),
        known: ipir_sp_core::probe::KNOWN
            .iter()
            .map(|name| name.to_string())
            .collect(),
    }
}

/// The profile `ipir-sp-1`'s constants.
#[napi(object)]
pub struct Profile {
    pub name: String,
    pub ring: u32,
    pub q_bits: u32,
    pub p_bits: u32,
    pub gadget_bits: u32,
    pub gadget_digits: u32,
    pub mask_bits: u32,
    pub query_bits: u32,
    pub response_bits: u32,
    pub max_rows: u32,
    pub max_cells: f64,
    pub header_bytes: u32,
    pub key_bytes: u32,
    /// The most requests one call holds.
    pub call_requests: u32,
}

/// The public setup of every table of a row count.
#[napi(object)]
pub struct Setup {
    pub profile: Profile,
    pub rows: u32,
    /// The setup identifier (32 bytes), which does not depend on the column count.
    pub setup_id: Buffer,
}

/// The profile and the setup identifier of the tables of `rows` rows.
#[napi]
pub fn setup(rows: u32) -> Result<Setup> {
    let id = guarded("setup", || ipir_sp_core::setup_id(rows as usize))?;
    Ok(Setup {
        profile: Profile {
            name: profile::NAME.to_string(),
            ring: profile::RING as u32,
            q_bits: profile::Q_BITS as u32,
            p_bits: profile::P_BITS as u32,
            gadget_bits: profile::GADGET_BITS as u32,
            gadget_digits: profile::GADGET_DIGITS as u32,
            mask_bits: profile::MASK_BITS as u32,
            query_bits: profile::QUERY_BITS as u32,
            response_bits: profile::RESPONSE_BITS as u32,
            max_rows: profile::MAX_ROWS as u32,
            max_cells: profile::MAX_CELLS as f64,
            header_bytes: profile::HEADER_BYTES as u32,
            key_bytes: profile::KEY_BYTES as u32,
            call_requests: ipir_sp_core::CALL_REQUESTS as u32,
        },
        rows,
        setup_id: id.to_vec().into(),
    })
}

#[napi(object)]
pub struct Sizes {
    pub request_bytes: u32,
    pub response_bytes: u32,
    pub masks_bytes: u32,
    pub block_masks_bytes: u32,
}

/// The byte lengths of a request, an answer and the masks file of a `rows × cols` table, and of one block's masks.
#[napi]
pub fn sizes(rows: u32, cols: u32) -> Result<Sizes> {
    let s = guarded("sizes", || {
        ipir_sp_core::sizes(rows as usize, cols as usize)
    })?;
    Ok(Sizes {
        request_bytes: s.request_bytes as u32,
        response_bytes: s.response_bytes as u32,
        masks_bytes: s.masks_bytes as u32,
        block_masks_bytes: s.block_masks_bytes as u32,
    })
}

#[napi(object)]
pub struct BuildOptions {
    /// The answer backend to place the table on first (one that passed the probe); the process's by default.
    pub backend: Option<String>,
    /// The pool the build runs on: `build` (the default: a quarter of the cores, at a lower priority, so that answers
    /// go on) or `main` (where answers run: for a start, before anything is answered).
    pub pool: Option<String>,
}

#[napi(object)]
pub struct Built {
    pub handle: u32,
    /// Each served block's masks, in order (`blockMasksBytes` each, no header).
    pub block_masks: Vec<Buffer>,
    /// The table's generation: 1.
    pub generation: f64,
    /// The build, wall time from the pool's start on it.
    pub build_ms: f64,
    /// The pool it ran on: `build` or `main`.
    pub pool: String,
    /// What the caller should know: the build pool's threads could not lower their priority (said once a process); a
    /// block of the build the GPU did not compile (the CPU did), and why.
    pub warnings: Vec<String>,
}

/// The pool `name` names (`build` when none).
fn pool_named(name: Option<String>) -> Result<Pool> {
    match name {
        None => Ok(Pool::Build),
        Some(name) => Pool::from_name(&name).ok_or_else(|| {
            invalid(format!(
                "a build runs on the pool \"build\" or \"main\", not {name:?}"
            ))
        }),
    }
}

type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;

/// Queues `work` on `pool` and returns its promise, settled from the pool's thread: resolved with `resolve`'s value,
/// or rejected with `work`'s error, or with a `[failed]` error naming `what` if it panicked. The build pool is made
/// before the promise, so that nothing can fail once the promise exists.
fn on_pool<'env, T, W>(
    env: &'env Env,
    pool: Pool,
    what: &'static str,
    work: impl FnOnce() -> Result<W> + Send + 'static,
    resolve: impl FnOnce(W) -> Resolver<T> + Send + 'static,
) -> Result<Object<'env>>
where
    T: ToNapiValue + 'static,
    W: Send + 'static,
{
    if pool == Pool::Build {
        pools::build_pool().map_err(core_error)?;
    }
    let (deferred, promise) = env.create_deferred::<T, Resolver<T>>()?;
    pools::spawn_build(pool, work, move |result| match result {
        Ok(Ok(value)) => deferred.resolve(resolve(value)),
        Ok(Err(error)) => deferred.reject(error),
        Err(_) => deferred.reject(kind_error("failed", format!("the IPIR+SP {what} panicked"))),
    })
    .map_err(core_error)?;
    Ok(promise)
}

/// Checks that `cells` (column-major blocks end to end) are whole blocks of `rows × RING` cells, at most
/// [`COPY_LIMIT_CELLS`] of them, and copies them, one vector a block. Runs on the calling thread, so that the caller's
/// array is read during the call only.
fn copy_blocks(cells: &[u16], rows: u32) -> Result<Vec<Vec<u16>>> {
    let block_len = rows as usize * profile::RING;
    if block_len == 0 || cells.is_empty() || !cells.len().is_multiple_of(block_len) {
        return Err(invalid(format!(
            "a table of {rows} rows is built from whole column blocks of {block_len} cells, got {} cells",
            cells.len()
        )));
    }
    if cells.len() > COPY_LIMIT_CELLS {
        return Err(invalid(format!(
            "one call copies at most {COPY_LIMIT_CELLS} cells (256 MiB), got {}: give a table's cells block by block \
             (beginBuild, addBuildCells, endBuild)",
            cells.len()
        )));
    }
    Ok(cells.chunks_exact(block_len).map(<[u16]>::to_vec).collect())
}

/// What a build hands to the JavaScript thread, which registers the table.
fn built(table: Table, masks: Vec<Vec<u8>>, build_ms: f64, pool: Pool) -> Resolver<Built> {
    let mut warnings: Vec<String> = pools::take_warning().into_iter().collect();
    warnings.extend(table.build_warnings().iter().cloned());
    Box::new(move |env| {
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        let generation = table.generation() as f64;
        register(&env, handle, table);
        Ok(Built {
            handle,
            block_masks: masks.into_iter().map(Buffer::from).collect(),
            generation,
            build_ms,
            pool: pool.name().to_string(),
            warnings,
        })
    })
}

/// What a build is checked against before any cell is copied: the shape, the backend it names first, if any (a name
/// the add-on knows), and the pool.
fn build_shape(
    rows: u32,
    capacity: u32,
    options: Option<BuildOptions>,
) -> Result<(Option<String>, Pool)> {
    let cols = (capacity as usize).saturating_mul(profile::RING);
    if capacity == 0 {
        return Err(invalid(
            "a table is allocated for at least one column block",
        ));
    }
    guarded("build", || ipir_sp_core::sizes(rows as usize, cols))?;
    let (first, pool) = options.map_or((None, None), |o| (o.backend, o.pool));
    if let Some(name) = &first {
        if !ipir_sp_core::probe::KNOWN.contains(&name.as_str()) {
            return Err(invalid(format!(
                "this add-on has no answer backend {name:?}; it knows {}",
                ipir_sp_core::probe::KNOWN.join(", ")
            )));
        }
    }
    Ok((first, pool_named(pool)?))
}

/// Queues the build of a table from its blocks (copied already) on `pool`, and returns its promise. The table is
/// placed on the process's answer backend (or the one named `first`) if it takes it, else on the next of the setting
/// that does; the process probes its backends first if it has not.
fn queue_build<'env>(
    env: &'env Env,
    rows: u32,
    capacity: u32,
    blocks: Vec<Vec<u16>>,
    first: Option<String>,
    pool: Pool,
) -> Result<Object<'env>> {
    if blocks.len() > capacity as usize {
        return Err(invalid(format!(
            "a table allocated for {capacity} column blocks is built with 1 to {capacity} blocks of cells, got {}",
            blocks.len()
        )));
    }
    // A process that has not probed its backends probes them now, on a thread started here; the build waits for it.
    if let Some(settings) = claim_probe(None, false).map_err(core_error)? {
        probe_in_background(Some(settings), drop)
            .map_err(|e| kind_error("failed", format!("the probe's thread did not start: {e}")))?;
    }
    on_pool(
        env,
        pool,
        "build",
        move || {
            hold::point(hold::Work::Builds);
            let started = Instant::now();
            let (table, masks) = guarded("build", || {
                let placement = wait_probed()?.placement(first.as_deref())?;
                Table::build_placed(rows as usize, capacity as usize, blocks, &placement)
            })?;
            Ok((table, masks, ms(started.elapsed())))
        },
        move |(table, masks, build_ms)| built(table, masks, build_ms, pool),
    )
}

/// Allocates a table of `rows` rows for `capacity` column blocks, from `cells`: the served blocks' cells,
/// column-major, blocks end to end (at least one block, at most [`COPY_LIMIT_CELLS`] cells). Resolves to its handle and
/// each served block's masks. The cells are copied before the call returns; the build runs on the build pool, or on
/// the main pool when `options.pool` is `main`. A table of more cells is built block by block: `beginBuild`. The table
/// is placed on the process's answer backend (or `options.backend`) if it takes it, else on the next of the setting
/// that does.
#[napi(ts_return_type = "Promise<Built>")]
pub fn build<'env>(
    env: &'env Env,
    rows: u32,
    capacity: u32,
    cells: Uint16Array,
    options: Option<BuildOptions>,
) -> Result<Object<'env>> {
    // The shape first, so that a refused one copies no cells.
    let (first, pool) = build_shape(rows, capacity, options)?;
    let blocks = copy_blocks(&cells, rows)?;
    drop(cells);
    queue_build(env, rows, capacity, blocks, first, pool)
}

/// A build given block by block: its shape, the backend it names first, its pool, and the blocks copied so far.
struct Builder {
    rows: u32,
    capacity: u32,
    first: Option<String>,
    pool: Pool,
    blocks: Vec<Vec<u16>>,
}

/// Starts a build of a table of `rows` rows for `capacity` column blocks whose cells are given block by block
/// (`addBuildCells`), for a table whose cells one call would not copy. Returns the build's handle, which `endBuild`
/// or `discardBuild` ends.
#[napi]
pub fn begin_build(rows: u32, capacity: u32, options: Option<BuildOptions>) -> Result<u32> {
    let (first, pool) = build_shape(rows, capacity, options)?;
    let handle = NEXT_BUILDER.fetch_add(1, Ordering::Relaxed);
    builders().insert(
        handle,
        Builder {
            rows,
            capacity,
            first,
            pool,
            blocks: Vec::new(),
        },
    );
    Ok(handle)
}

/// Copies one or more whole column blocks of the build's cells (column-major, blocks end to end, at most
/// [`COPY_LIMIT_CELLS`] cells), after the blocks given before. Returns the count of blocks given so far.
#[napi]
pub fn add_build_cells(builder: u32, cells: Uint16Array) -> Result<u32> {
    let mut builders = builders();
    let build = builders.get_mut(&builder).ok_or_else(|| {
        invalid(format!(
            "no build has handle {builder}: it ended, was discarded, or never began"
        ))
    })?;
    let blocks = copy_blocks(&cells, build.rows)?;
    drop(cells);
    if build.blocks.len() + blocks.len() > build.capacity as usize {
        return Err(invalid(format!(
            "a table allocated for {} column blocks is built with 1 to {} blocks of cells, got {}",
            build.capacity,
            build.capacity,
            build.blocks.len() + blocks.len()
        )));
    }
    build.blocks.extend(blocks);
    Ok(build.blocks.len() as u32)
}

/// Ends a build given block by block: builds the table from the blocks given, on the pool its options named, and
/// resolves as `build` does.
#[napi(ts_return_type = "Promise<Built>")]
pub fn end_build<'env>(env: &'env Env, builder: u32) -> Result<Object<'env>> {
    let build = builders().remove(&builder).ok_or_else(|| {
        invalid(format!(
            "no build has handle {builder}: it ended, was discarded, or never began"
        ))
    })?;
    if build.blocks.is_empty() {
        return Err(invalid(
            "a table is built from at least one column block of cells, got none",
        ));
    }
    queue_build(
        env,
        build.rows,
        build.capacity,
        build.blocks,
        build.first,
        build.pool,
    )
}

/// Drops a build given block by block, and the blocks copied for it. False if there was none of that handle.
#[napi]
pub fn discard_build(builder: u32) -> bool {
    builders().remove(&builder).is_some()
}

/// For comparisons with another server only: a table on upstream's `NativePublicSetup::new` with this seed and
/// snapshot (32 bytes each), as earlier servers of this scheme made their setups; all of its `cols` served, never
/// grown. The cells are copied before the call returns.
#[napi(ts_return_type = "Promise<Built>")]
pub fn build_on_upstream_setup<'env>(
    env: &'env Env,
    rows: u32,
    cols: u32,
    cells: Uint16Array,
    seed: Uint8Array,
    snapshot: Uint8Array,
) -> Result<Object<'env>> {
    let bytes32 = |value: &[u8], what: &str| -> Result<[u8; 32]> {
        value
            .try_into()
            .map_err(|_| invalid(format!("{what} must be 32 bytes, got {}", value.len())))
    };
    let (seed, snapshot) = (
        bytes32(&seed, "the seed")?,
        bytes32(&snapshot, "the snapshot")?,
    );
    let blocks = copy_blocks(&cells, rows)?;
    drop(cells);
    on_pool(
        env,
        Pool::Main,
        "build",
        move || {
            let started = Instant::now();
            let (table, masks) = Table::build_on_upstream_setup(
                rows as usize,
                cols as usize,
                seed,
                snapshot,
                blocks,
                Arc::new(ipir_sp_core::CpuBackend),
            )
            .map_err(core_error)?;
            Ok((table, masks, ms(started.elapsed())))
        },
        |(table, masks, build_ms)| built(table, masks, build_ms, Pool::Main),
    )
}

/// For tests only: a build as `build` makes it, on the pool `options.pool` names, resolving to the names of the
/// threads that compiled its blocks' hints (`ipir_sp_core::pools::Witness`). The table is not kept.
#[doc(hidden)]
#[napi(ts_return_type = "Promise<string[]>")]
pub fn test_witness_build<'env>(
    env: &'env Env,
    rows: u32,
    capacity: u32,
    cells: Uint16Array,
    options: Option<BuildOptions>,
) -> Result<Object<'env>> {
    let (_, pool) = build_shape(rows, capacity, options)?;
    let blocks = copy_blocks(&cells, rows)?;
    drop(cells);
    on_pool(
        env,
        pool,
        "build",
        move || {
            let witness = Witness::new();
            let cpu = Arc::new(ipir_sp_core::CpuBackend);
            Table::build_witnessed(rows as usize, capacity as usize, blocks, cpu, &witness)
                .map_err(core_error)?;
            Ok(witness.threads())
        },
        |threads| -> Resolver<Vec<String>> { Box::new(move |_env| Ok(threads)) },
    )
}

/// For tests only: `compileBlock`, as it runs (the cells taken at the call, the compile in the table's lane, the block
/// put in place on the JavaScript thread when the promise settles), resolving to the names of the threads that
/// compiled the block's hints.
#[doc(hidden)]
#[napi(ts_return_type = "Promise<string[]>")]
pub fn test_witness_compile<'env>(env: &'env Env, handle: u32, block: u32) -> Result<Object<'env>> {
    let table = table(handle)?;
    let job = guarded("compile", || table.begin_compile(block as usize))?;
    let (deferred, promise) = env.create_deferred::<Vec<String>, Resolver<Vec<String>>>()?;
    let lane = table.clone();
    lane.queue_block_work(move || {
        let witness = Witness::new();
        match guarded("compile", || table.compile_aside_witnessed(job, &witness)) {
            Ok(aside) => {
                let threads = witness.threads();
                deferred.resolve(Box::new(move |_env| {
                    guarded("compile", || table.put_compiled(aside))?;
                    Ok(threads)
                }))
            }
            Err(error) => deferred.reject(error),
        }
    });
    Ok(promise)
}

/// For tests only: a build on the pool `options.pool` names whose work panics. Its promise rejects as a build's panic
/// does, and the pool goes on.
#[doc(hidden)]
#[napi(ts_return_type = "Promise<void>")]
pub fn test_panicking_build<'env>(
    env: &'env Env,
    options: Option<BuildOptions>,
) -> Result<Object<'env>> {
    let pool = pool_named(options.and_then(|o| o.pool))?;
    on_pool(
        env,
        pool,
        "build",
        || -> Result<()> { panic!("a build made to panic, for a test") },
        |()| -> Resolver<()> { Box::new(|_env| Ok(())) },
    )
}

/// Writes `cells` along row `row` from column `col`, in place; answers see them once each block written is compiled
/// again. Returns the blocks written. Runs on the calling thread: the first write to a served block after its compile
/// copies the block's cells (`rows × 2,048 × 2` bytes).
#[napi]
pub fn write(handle: u32, row: u32, col: u32, cells: Uint16Array) -> Result<Vec<u32>> {
    let table = table(handle)?;
    let blocks = guarded("write", || table.write(row as usize, col as usize, &cells))?;
    Ok(blocks.into_iter().map(|b| b as u32).collect())
}

#[napi(object)]
pub struct Compiled {
    pub block: u32,
    /// The block's masks now served (`blockMasksBytes`, no header).
    pub masks: Buffer,
    /// The count of served blocks after the compile.
    pub blocks: u32,
    /// The table's generation after the compile.
    pub generation: f64,
    /// True when later cells of the block were served while it compiled: it was dropped, and `masks` are the block's
    /// served now.
    pub dropped: bool,
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
    /// What the caller should know: the backend panicked when told of the block, and the CPU answers from now on.
    pub warnings: Vec<String>,
}

/// Compiles block `block` from its cells as written when this is called: again, or for the first time when it is the
/// first block past the served ones, which serves it. Cells written after the call do not reach it. Runs on the main
/// pool; the block is put in place in the step that settles the promise, on the JavaScript thread, and answers go on
/// with the block's old state until then. The compiled state it replaces is dropped (freed once no answer uses it).
#[napi(ts_return_type = "Promise<Compiled>")]
pub fn compile_block<'env>(env: &'env Env, handle: u32, block: u32) -> Result<Object<'env>> {
    let table = table(handle)?;
    let job = guarded("compile", || table.begin_compile(block as usize))?;
    let (deferred, promise) = env.create_deferred::<Compiled, Resolver<Compiled>>()?;
    let lane = table.clone();
    lane.queue_block_work(move || {
        match guarded("compile", || {
            hold::point(hold::Work::BlockJobs);
            table.compile_aside(job)
        }) {
            Ok(aside) => {
                hold::done(hold::Work::BlockJobs);
                deferred.resolve(Box::new(move |_env| {
                    let compiled = guarded("compile", || table.put_compiled(aside))?;
                    drop(compiled.previous);
                    Ok(Compiled {
                        block: compiled.index as u32,
                        masks: compiled.masks.into(),
                        blocks: compiled.served as u32,
                        generation: compiled.generation as f64,
                        dropped: compiled.dropped,
                        hints_ms: ms(compiled.timing.hints),
                        packing_ms: ms(compiled.timing.packing),
                        compile_ms: ms(compiled.timing.total),
                        warnings: compiled.warnings,
                    })
                }))
            }
            Err(error) => {
                hold::done(hold::Work::BlockJobs);
                deferred.reject(error)
            }
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct Answers {
    /// The answers laid end to end, in the requests' order.
    pub answers: Buffer,
    pub count: u32,
    /// The table's generation they were made at: the masks of that generation decode them.
    pub generation: f64,
    /// The backend that answered.
    pub backend: String,
    pub warnings: Vec<String>,
    /// The device's own time for the call, in milliseconds, when the process times its calls.
    pub device_ms: Option<f64>,
    /// A change of the table's placement the call made or met, said once (the warnings of later answers repeat the
    /// state): the table moved to the CPU after its GPU failed, or was placed on the GPU again.
    pub placement: Option<String>,
}

/// The answers in flight in this process: called and not yet ended on the pool.
static ANSWERS_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

/// The most answers in flight in this process when `configureAnswers` set none.
pub const DEFAULT_ANSWERS_IN_FLIGHT: usize = 64;

static MAX_ANSWERS_IN_FLIGHT: AtomicUsize = AtomicUsize::new(DEFAULT_ANSWERS_IN_FLIGHT);

/// One answer in flight, counted until it is dropped.
struct InFlight;

impl InFlight {
    /// Counts one more answer in flight, or refuses (`[busy]`) when the bound is reached.
    fn take() -> Result<Self> {
        let max = MAX_ANSWERS_IN_FLIGHT.load(Ordering::SeqCst);
        ANSWERS_IN_FLIGHT
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < max).then_some(n + 1)
            })
            .map(|_| Self)
            .map_err(|n| {
                kind_error(
                    "busy",
                    format!(
                        "{n} answers are in flight, the most this process takes: call again shortly (nothing was \
                         answered)"
                    ),
                )
            })
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        ANSWERS_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Calls queued for a device that the CPU answered on a device's thread (a failure found while answering): counted for
/// the tests.
static CPU_ANSWERS_ON_DEVICE_THREADS: AtomicUsize = AtomicUsize::new(0);

/// Threads of the add-on that answer the calls to tables on a GPU: each waits while the device works, so that no
/// worker of rayon's pool does. Four, as many as libuv's pool, where such calls waited before answers moved to rayon.
pub const DEVICE_THREADS: usize = 4;

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Queues `job` on the add-on's threads for device calls, started at the first use. Gives `job` back when none of
/// them could be started.
fn on_device_thread(job: Job) -> std::result::Result<(), Job> {
    static QUEUE: OnceLock<Option<mpsc::Sender<Job>>> = OnceLock::new();
    let queue = QUEUE.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<Job>();
        let receiver = Arc::new(Mutex::new(receiver));
        let started = (0..DEVICE_THREADS)
            .filter(|i| {
                let receiver = receiver.clone();
                std::thread::Builder::new()
                    .name(format!("ipir-sp-device-{i}"))
                    .spawn(move || loop {
                        let next = receiver
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .recv();
                        match next {
                            // A job catches its own panics; this keeps the thread if one does not.
                            Ok(job) => drop(catch_unwind(AssertUnwindSafe(job))),
                            Err(_) => break,
                        }
                    })
                    .is_ok()
            })
            .count();
        (started > 0).then_some(sender)
    });
    match queue {
        Some(sender) => sender.send(job).map_err(|unsent| unsent.0),
        None => Err(job),
    }
}

/// Answers a call: 1 to 32 requests (the profile's `callRequests`) laid end to end, each `requestBytes` of the table's
/// rows. The answer works on the blocks the table serves now, when it is called, whatever is served before it runs.
///
/// On the calling thread, before anything is copied or queued: a call that is not whole requests, or holds more than
/// 32, is refused (`[refused]`); above the bound of answers in flight in the process (`configureAnswers`), the call is
/// refused (`[busy]`), nothing answered, to be made again later. Then the call is copied and answered on rayon's pool,
/// or, for a call a GPU answers, on one of the add-on's threads for device calls ([`DEVICE_THREADS`]), which settles
/// the promise: no libuv thread waits on an answer, and no worker of rayon's pool waits for a device. A call to a table
/// on a GPU that the CPU will answer (its blocks no longer on the device, its scratch over the budget, the device
/// failed) is queued on rayon's pool and holds no thread for device calls; a call made against the blocks the GPU
/// holds keeps them there until it is answered. Every request is checked first; one the scheme refuses refuses the
/// call (`[refused]`).
///
/// A call the CPU answers that is made while its table is answering waits for that answer to end, and shares the next
/// pass over the table with the other calls that wait then (`Table::respond_merged`): the table is read from memory
/// once for all of them. A call made to a table that is not answering starts at once; no call waits on purpose. The
/// answers are the bytes each call gets alone.
#[napi(ts_return_type = "Promise<Answers>")]
pub fn respond<'env>(env: &'env Env, handle: u32, call: Uint8Array) -> Result<Object<'env>> {
    let table = table(handle)?;
    let requests = guarded("answer", || table.call_requests(call.len()))?;
    let ticket = InFlight::take()?;
    let call = call.to_vec();
    // The call is made now: its blocks are the ones served now, and the table's backend says where it is answered. A
    // device keeps those blocks on it until the call is answered.
    let asked = table.ask(requests);
    let on_device = asked.on_device();
    let (deferred, promise) = env.create_deferred::<Answers, Resolver<Answers>>()?;
    let settle = move |result: Result<ipir_sp_core::Answers>| {
        // Counted out before the promise settles, so that a call made when it settles finds the room.
        drop(ticket);
        match result {
            Ok(output) => deferred.resolve(Box::new(move |_env| {
                Ok(Answers {
                    answers: output.bytes.into(),
                    count: output.count as u32,
                    generation: output.generation as f64,
                    backend: output.backend,
                    warnings: output.warnings,
                    device_ms: output.device_ms,
                    placement: output.placement,
                })
            })),
            Err(error) => deferred.reject(error),
        }
    };
    if !on_device {
        // A call the CPU answers shares its pass over the table with the calls that wait when the pass starts.
        if !hold::any() {
            table.respond_merged(asked, call, move |result| {
                settle(result.map_err(core_error))
            });
            return Ok(promise);
        }
        // A test holds the answers: each call waits at the hold point on the pool, as it did when it was answered there.
        rayon::spawn(move || {
            match guarded("answer", || {
                hold::point(hold::Work::Answers);
                Ok(())
            }) {
                Ok(()) => table.respond_merged(asked, call, move |result| {
                    settle(result.map_err(core_error))
                }),
                Err(error) => settle(Err(error)),
            }
        });
        return Ok(promise);
    }
    let job: Job = Box::new(move || {
        let result = guarded("answer", || {
            hold::point(hold::Work::Answers);
            table.respond_at(asked.snapshot(), &call)
        });
        if result
            .as_ref()
            .is_ok_and(|output| output.backend == ipir_sp_core::CPU)
        {
            CPU_ANSWERS_ON_DEVICE_THREADS.fetch_add(1, Ordering::SeqCst);
        }
        drop((table, asked, call));
        settle(result);
    });
    // A process that cannot start a thread answers on the pool rather than not at all.
    if let Err(job) = on_device_thread(job) {
        rayon::spawn(job);
    }
    Ok(promise)
}

#[napi(object)]
pub struct AnswerOptions {
    /// The most answers in flight in the process (called, not yet ended): a whole number of 1 or more; 64 by default.
    pub max_in_flight: Option<f64>,
}

/// Sets the bound of answers in flight in the process; a call above it is refused at once (`[busy]`). It applies to
/// calls made after it; answers in flight are not touched.
#[napi]
pub fn configure_answers(options: AnswerOptions) -> Result<()> {
    if let Some(max) = options.max_in_flight {
        if !(max.is_finite() && max.fract() == 0.0 && max >= 1.0 && max <= u32::MAX as f64) {
            return Err(invalid(format!(
                "the most answers in flight is a whole number from 1 to 2^32 - 1, got {max}"
            )));
        }
        MAX_ANSWERS_IN_FLIGHT.store(max as usize, Ordering::SeqCst);
    }
    Ok(())
}

/// A run of cells along one row from column `col` of the table, inside the block prepared.
#[napi(object)]
pub struct BlockRun {
    pub row: u32,
    pub col: u32,
    pub cells: Uint16Array,
}

/// A block's new cells: all of them (`rows × 2,048`, column-major), or runs written over its cells as they are, or
/// both (the runs over the cells given).
#[napi(object)]
pub struct BlockEdits {
    pub cells: Option<Uint16Array>,
    pub runs: Option<Vec<BlockRun>>,
}

#[napi(object)]
pub struct Prepared {
    /// The number `serveBlocks` and `discardPrepared` take, unique in the process.
    pub prepared: u32,
    /// The number of the table it was prepared for (`info(handle).number`).
    pub table: f64,
    pub block: u32,
    /// The block's masks once served (`blockMasksBytes`, no header).
    pub masks: Buffer,
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
    /// For each run given, in order, the cells it replaced, as the cells it was written over held them before any run
    /// of the preparation: what an answer at an earlier height takes those cells back to.
    pub replaced: Vec<Uint16Array>,
}

/// Compiles block `block` aside, without serving it, from its new cells or the runs written into it (`edits`), over
/// its cells as written when this is called. The cells and the runs are copied before the call returns, and a write
/// after it does not reach the block; it is compiled on rayon's pool. Answers do not see the block, and the table's
/// cells do not change, until `serveBlocks`.
#[napi(ts_return_type = "Promise<Prepared>")]
pub fn prepare_block<'env>(
    env: &'env Env,
    handle: u32,
    block: u32,
    edits: Option<BlockEdits>,
) -> Result<Object<'env>> {
    let table = table(handle)?;
    let (cells, runs) = edits.map_or((None, Vec::new()), |e| {
        (e.cells, e.runs.unwrap_or_default())
    });
    let job = guarded("compile", || {
        let runs: Vec<Run<'_>> = runs
            .iter()
            .map(|run| Run {
                row: run.row as usize,
                col: run.col as usize,
                cells: &run.cells,
            })
            .collect();
        table.begin_prepare(block as usize, cells.as_deref(), &runs)
    })?;
    drop((cells, runs));
    let (deferred, promise) = env.create_deferred::<Prepared, Resolver<Prepared>>()?;
    let lane = table.clone();
    lane.queue_block_work(move || {
        let result = guarded("compile", || {
            hold::point(hold::Work::BlockJobs);
            table.finish_prepare(job)
        });
        hold::done(hold::Work::BlockJobs);
        match result.and_then(|p| {
            u32::try_from(p.id)
                .map(|id| (id, p))
                .map_err(|_| kind_error("failed", "prepared block numbers ran out"))
        }) {
            Ok((id, p)) => deferred.resolve(Box::new(move |_env| {
                Ok(Prepared {
                    prepared: id,
                    table: p.table as f64,
                    block: p.index as u32,
                    masks: p.masks.into(),
                    hints_ms: ms(p.timing.hints),
                    packing_ms: ms(p.timing.packing),
                    compile_ms: ms(p.timing.total),
                    replaced: p.replaced.into_iter().map(Uint16Array::new).collect(),
                })
            })),
            Err(error) => deferred.reject(error),
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct ServedBlocks {
    /// The count of served blocks after it.
    pub blocks: u32,
    /// The table's generation after it.
    pub generation: f64,
    /// The blocks served, in increasing order.
    pub served: Vec<u32>,
    /// The other prepared blocks of the blocks served, which could no longer be served: dropped.
    pub dropped: Vec<u32>,
    /// What the caller should know: the backend panicked when told of the set, and the CPU answers from now on.
    pub warnings: Vec<String>,
    /// The blocks the serve replaced (none for a block served for the first time), each registered as a past block
    /// the caller releases (`releasePast`).
    pub previous: Vec<Past>,
}

/// Serves the prepared blocks `prepared` of the table together, at once: an answer called before sees none of them,
/// one called after sees all. All are checked first; a refusal serves none and keeps them prepared (a number of
/// another table's prepared block is refused: numbers are unique in the process). The blocks they replace are handed
/// back as past blocks (`previous`), each held until `releasePast`; the table's other prepared blocks of the blocks
/// served are dropped.
#[napi]
pub fn serve_blocks(handle: u32, prepared: Vec<u32>) -> Result<ServedBlocks> {
    let table = table(handle)?;
    let ids: Vec<u64> = prepared.into_iter().map(u64::from).collect();
    let served = guarded("serve", || table.serve(&ids))?;
    // Registered after the serve: it is in place, and nothing below can fail it.
    let previous = served
        .previous
        .into_iter()
        .filter_map(|block| table.keep_past(block).ok())
        .map(register_past)
        .collect();
    Ok(ServedBlocks {
        blocks: served.served as u32,
        generation: served.generation as f64,
        served: served.indexes.into_iter().map(|i| i as u32).collect(),
        dropped: served.dropped.into_iter().map(|id| id as u32).collect(),
        warnings: served.warnings,
        previous,
    })
}

/// Past blocks by handle, until `releasePast`.
static PAST: Mutex<BTreeMap<u32, Arc<PastBlock>>> = Mutex::new(BTreeMap::new());
static NEXT_PAST: AtomicU32 = AtomicU32::new(1);

fn past_blocks() -> MutexGuard<'static, BTreeMap<u32, Arc<PastBlock>>> {
    PAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn past(handle: u32) -> Result<Arc<PastBlock>> {
    past_blocks().get(&handle).cloned().ok_or_else(|| {
        invalid(format!(
            "no past block has handle {handle}: it was released, or never handed back"
        ))
    })
}

/// A block a serve replaced, registered as a past block.
#[napi(object)]
pub struct Past {
    /// The handle `letGoPast`, `pastInfo`, `releasePast` and `respondPast` take.
    pub handle: u32,
    /// The block's index in its table.
    pub block: u32,
    /// Its masks as they were served (`blockMasksBytes`, no header).
    pub masks: Buffer,
}

fn register_past(block: PastBlock) -> Past {
    let handle = NEXT_PAST.fetch_add(1, Ordering::Relaxed);
    let past = Past {
        handle,
        block: block.index() as u32,
        masks: block.masks().to_vec().into(),
    };
    past_blocks().insert(handle, Arc::new(block));
    past
}

/// What a past block holds now.
#[napi(object)]
pub struct PastInfo {
    pub block: u32,
    pub rows: u32,
    /// Its compiled state is in memory.
    pub loaded: bool,
    /// Its compiled state is being made again.
    pub making: bool,
    /// Bytes of its compiled state, while it is in memory.
    pub bytes: f64,
    /// Times its state was made again for answers: the answers that need it at once share one making.
    pub made: u32,
    /// How long that took, all of them together.
    pub made_ms: f64,
    /// Times making it failed.
    pub failed: u32,
}

/// The past block under `handle`, or null when there is none.
#[napi]
pub fn past_info(handle: u32) -> Option<PastInfo> {
    let past = past_blocks().get(&handle).cloned()?;
    let info = past.info();
    Some(PastInfo {
        block: info.index as u32,
        rows: info.rows as u32,
        loaded: info.loaded,
        making: info.making,
        bytes: info.bytes as f64,
        made: info.made as u32,
        made_ms: ms(info.made_in),
        failed: info.failed as u32,
    })
}

/// Past blocks registered.
#[napi]
pub fn past_count() -> u32 {
    past_blocks().len() as u32
}

/// Frees a past block; an answer that took its state, or waits for it, is finished with it. False if there was none.
#[napi]
pub fn release_past(handle: u32) -> bool {
    past_blocks().remove(&handle).is_some()
}

/// Lets a past block's state go from memory; the next answer that needs it makes it again and leaves it in memory.
/// Returns whether it was there.
#[napi]
pub fn let_go_past(handle: u32) -> Result<bool> {
    Ok(past(handle)?.let_go())
}

/// What an answer at an earlier height answers with, beside the call.
#[napi(object)]
pub struct PastAnswer {
    /// The column blocks answered: those the table served at that height.
    pub blocks: u32,
    /// For each answered block that changed since, the past block it was served as then (by handle).
    pub states: Vec<u32>,
    /// The cells written since, each once: their rows, their columns (the table's) and their values then, three
    /// arrays of one length.
    pub rows: Uint32Array,
    pub cols: Uint32Array,
    pub before: Uint16Array,
}

/// Answers a call as the table was at an earlier height (`ipir_sp_core::Table::respond_past`): 1 to 32 requests laid
/// end to end, refused as `respond` refuses them; counted in the answers in flight as `respond` is. The table's served
/// blocks, the past blocks with their states in memory and the cells are taken on the calling thread. On rayon's pool the
/// requests are checked, then a state not in memory starts being made again, or the making under way is joined; the
/// call is refused (`[past-busy]`) when it must start one and as many calls make states as the process takes. Once its
/// states are made, the answer runs on rayon's pool, on the CPU, whatever backend answers the table's calls (never on a
/// thread for device calls), and settles the promise from there. Its answers name the CPU, with no placement and no
/// device time.
#[napi(ts_return_type = "Promise<Answers>")]
pub fn respond_past<'env>(
    env: &'env Env,
    handle: u32,
    call: Uint8Array,
    past_answer: PastAnswer,
) -> Result<Object<'env>> {
    let table = table(handle)?;
    guarded("answer", || table.call_requests(call.len()))?;
    let (rows, cols, before) = (&past_answer.rows, &past_answer.cols, &past_answer.before);
    if rows.len() != cols.len() || rows.len() != before.len() {
        return Err(invalid(format!(
            "the cells to take back are three arrays of one length, got {}, {} and {}",
            rows.len(),
            cols.len(),
            before.len()
        )));
    }
    let changes: Vec<CellBefore> = (0..rows.len())
        .map(|i| CellBefore {
            row: rows[i],
            col: cols[i],
            before: before[i],
        })
        .collect();
    let states = past_answer
        .states
        .iter()
        .map(|&h| past(h))
        .collect::<Result<Vec<_>>>()?;
    let ticket = InFlight::take()?;
    let blocks = past_answer.blocks as usize;
    let taken = table.take_past(table.snapshot(), blocks, &states, changes);
    let call = call.to_vec();
    let (deferred, promise) = env.create_deferred::<Answers, Resolver<Answers>>()?;
    let settle = move |result: Result<ipir_sp_core::Answers>| {
        // Counted out before the promise settles, so that a call made when it settles finds the room.
        drop(ticket);
        match result {
            Ok(output) => deferred.resolve(Box::new(move |_env| {
                Ok(Answers {
                    answers: output.bytes.into(),
                    count: output.count as u32,
                    generation: output.generation as f64,
                    backend: output.backend,
                    warnings: output.warnings,
                    device_ms: output.device_ms,
                    placement: output.placement,
                })
            })),
            Err(error) => deferred.reject(error),
        }
    };
    rayon::spawn(move || {
        let started = guarded("answer", || {
            hold::point(hold::Work::Answers);
            table.start_past(&call, taken)
        });
        match started {
            // From this thread when its states are in memory, else from the one that made the last of them, which is no
            // worker of a pool: the answer runs on rayon's own pool either way.
            Ok(started) => started.when_made(move |started| {
                rayon::spawn(move || {
                    let result = guarded("answer", || table.answer_past(&call, started));
                    drop((table, call));
                    settle(result);
                });
            }),
            Err(error) => settle(Err(error)),
        }
    });
    Ok(promise)
}

/// Drops a prepared block. False if the table has none of that number (another table's is left alone).
#[napi]
pub fn discard_prepared(handle: u32, prepared: u32) -> Result<bool> {
    Ok(table(handle)?.discard(u64::from(prepared)))
}

/// Masks with the generation they belong to.
#[napi(object)]
pub struct Masks {
    pub bytes: Buffer,
    /// The table's generation they were read at: they decode the answers of that generation.
    pub generation: f64,
}

/// A served block's masks (`blockMasksBytes`, no header), with their generation, read in one step.
#[napi]
pub fn masks(handle: u32, block: u32) -> Result<Masks> {
    let table = table(handle)?;
    let snapshot = table.snapshot();
    let masks = guarded("masks", || snapshot.block_masks(block as usize))?;
    debug_assert_eq!(masks.len(), BLOCK_MASKS_BYTES);
    Ok(Masks {
        bytes: masks.into(),
        generation: snapshot.generation() as f64,
    })
}

/// The table's published masks file for its served blocks, as a wallet's client loads it, with its generation, read
/// in one step.
#[napi]
pub fn published_masks(handle: u32) -> Result<Masks> {
    let table = table(handle)?;
    let snapshot = table.snapshot();
    let bytes = guarded("masks", || Ok(snapshot.published_masks()))?;
    Ok(Masks {
        bytes: bytes.into(),
        generation: snapshot.generation() as f64,
    })
}

/// Adds a table to the registry under `handle`, and tells V8 of the memory behind it (its cells for the whole
/// capacity and its served blocks' compiled state), so that a forgotten table's small JavaScript object is collected
/// as soon as that memory warrants.
fn register(env: &Env, handle: u32, table: Table) {
    let info = table.info();
    let bytes = i64::try_from(info.cells_bytes + info.packing_bytes).unwrap_or(i64::MAX);
    // A failed report changes nothing but when V8 collects.
    let _ = env.adjust_external_memory(bytes);
    tables().insert(
        handle,
        Entry {
            table: Arc::new(table),
            bytes,
        },
    );
}

/// Removes a table from the registry, and its memory from what V8 is told of; it is freed once no answer or block
/// work is in flight. False if there was none.
#[napi]
pub fn release(env: Env, handle: u32) -> bool {
    match tables().remove(&handle) {
        Some(entry) => {
            let _ = env.adjust_external_memory(-entry.bytes);
            true
        }
        None => false,
    }
}

#[napi(object)]
pub struct TableInfo {
    /// The table's number in the process (answer backends name tables by it).
    pub number: f64,
    pub rows: u32,
    /// Column blocks allocated.
    pub capacity: u32,
    /// Column blocks served: the first ones.
    pub blocks: u32,
    /// The table's generation: raised by every change of what answers see.
    pub generation: f64,
    pub setup_id: Buffer,
    /// The backend that answers it now.
    pub backend: String,
    /// Why it is not on the first backend of its placement (the process's, unless the build named another).
    pub backend_reason: Option<String>,
    /// Bytes its backend holds on the device for it (0 on the CPU).
    pub device_bytes: f64,
    pub growable: bool,
    pub cells_bytes: f64,
    pub packing_bytes: f64,
    /// Blocks written since they were last compiled.
    pub pending: Vec<u32>,
    /// The numbers of the blocks prepared and not served yet.
    pub prepared: Vec<u32>,
    /// The pool that built it: `build` or `main`.
    pub pool: String,
}

/// The table under `handle`, or null when there is none.
#[napi]
pub fn info(handle: u32) -> Option<TableInfo> {
    let table = tables().get(&handle).map(|entry| entry.table.clone())?;
    let info = table.info();
    Some(TableInfo {
        number: info.number as f64,
        rows: info.rows as u32,
        capacity: info.capacity as u32,
        blocks: info.served as u32,
        generation: info.generation as f64,
        setup_id: info.setup_id.to_vec().into(),
        backend: info.backend,
        backend_reason: info.backend_reason,
        device_bytes: info.device_bytes as f64,
        growable: info.growable,
        cells_bytes: info.cells_bytes as f64,
        packing_bytes: info.packing_bytes as f64,
        pending: info.pending.into_iter().map(|b| b as u32).collect(),
        prepared: info.prepared.into_iter().map(|(id, _)| id as u32).collect(),
        pool: info.pool.name().to_string(),
    })
}

/// Tables in the registry.
#[napi]
pub fn table_count() -> u32 {
    tables().len() as u32
}

/// One pool of threads, now.
#[napi(object)]
pub struct PoolInfo {
    pub threads: u32,
    /// Its threads' priority as the system reported it: `nice 10`, `nice 0` (Linux), `qos utility`, `qos default`
    /// (macOS), `unknown`; `mixed: …` when its threads differ.
    pub priority: String,
    /// Whether the add-on lowered its threads' priority (the build pool's, on Linux and macOS).
    pub lowered: bool,
    /// Why its threads' priority could not be lowered, when it could not.
    pub warning: Option<String>,
    /// Builds running on it.
    pub running: u32,
    /// Builds queued on it and not started.
    pub waiting: u32,
}

/// The calls that make the states of earlier heights again.
#[napi(object)]
pub struct PastPlaces {
    /// The most at a time in the process: one for each processor it is given, and never more than 4.
    pub most: u32,
    /// Those that make states now.
    pub taken: u32,
}

/// The two pools, and the places of the calls that make the states of earlier heights again.
#[napi(object)]
pub struct Pools {
    /// rayon's global pool: answers, a block's compile, a build sent there.
    pub main: PoolInfo,
    /// The pool of full builds.
    pub build: PoolInfo,
    pub past: PastPlaces,
}

fn pool_info(status: PoolStatus) -> PoolInfo {
    PoolInfo {
        threads: status.threads as u32,
        priority: status.priority,
        lowered: status.lowered,
        warning: status.warning,
        running: status.running as u32,
        waiting: status.waiting as u32,
    }
}

/// The two pools now. Makes the build pool if no build made it yet (which fixes its size). It waits for no thread of
/// either pool: the main pool's priority is read when the add-on is loaded.
#[napi]
pub fn pools() -> Result<Pools> {
    let [main, build] = guarded("pools", pools::status)?;
    Ok(Pools {
        main: pool_info(main),
        build: pool_info(build),
        past: PastPlaces {
            most: ipir_sp_core::past_places() as u32,
            taken: ipir_sp_core::past_places_taken() as u32,
        },
    })
}

#[napi(object)]
pub struct PoolOptions {
    /// The build pool's thread count: a whole number from 1 to rayon's limit (65,535).
    pub build_threads: Option<f64>,
}

/// Sets the build pool's size before its first use (a build or `pools()`). The size in force again succeeds; another
/// is refused (`[invalid]`), as is a number that is not a whole number of threads.
#[napi]
pub fn configure_pools(options: PoolOptions) -> Result<()> {
    if let Some(threads) = options.build_threads {
        if !(threads.is_finite() && threads.fract() == 0.0 && threads >= 0.0) {
            return Err(invalid(format!(
                "the build pool's size is a whole number of threads from 1 to {}, got {threads}",
                rayon::max_num_threads()
            )));
        }
        guarded("pools", || pools::set_build_threads(threads as usize))?;
    }
    Ok(())
}

/// How a kind of pool work behaves at its hold point, for tests only: `run` (the default), `hold` (wait there until
/// set to `run` again) or `panic`.
#[doc(hidden)]
#[napi(object)]
pub struct TestHold {
    /// `respond`'s work.
    pub answers: Option<String>,
    /// `compileBlock`'s and `prepareBlock`'s work.
    pub block_jobs: Option<String>,
    /// `build`'s and `endBuild`'s work.
    pub builds: Option<String>,
    /// The probe of the answer backends.
    pub probe: Option<String>,
    /// The making of an earlier height's state (`panic` fails it).
    pub past_states: Option<String>,
}

/// For tests only: makes pool work wait at its hold point (after what it took at its call, before it compiles or
/// answers), panic there, or run.
#[doc(hidden)]
#[napi]
pub fn test_hold(options: TestHold) -> Result<()> {
    if options.past_states.is_some() {
        ipir_sp_core::before_making_past(|| hold::point(hold::Work::PastStates));
    }
    for (work, mode) in [
        (hold::Work::Answers, options.answers),
        (hold::Work::BlockJobs, options.block_jobs),
        (hold::Work::Builds, options.builds),
        (hold::Work::Probe, options.probe),
        (hold::Work::PastStates, options.past_states),
    ] {
        if let Some(mode) = mode {
            let mode = hold::Mode::from_name(&mode)
                .ok_or_else(|| invalid(format!("a hold is run, hold or panic, not {mode:?}")))?;
            hold::set(work, mode);
        }
    }
    Ok(())
}

/// Counts of pool work, for tests only.
#[doc(hidden)]
#[napi(object)]
pub struct TestHolds {
    /// Answers in flight in the process.
    pub answers_in_flight: u32,
    /// `respond`'s work waiting at its hold point.
    pub answers_waiting: u32,
    /// `compileBlock`'s and `prepareBlock`'s work waiting at its hold point.
    pub block_jobs_waiting: u32,
    /// `compileBlock`'s and `prepareBlock`'s work ended on the pool (their promise is settled after).
    pub block_jobs_done: f64,
    /// `build`'s and `endBuild`'s work waiting at its hold point.
    pub builds_waiting: u32,
    /// The probe waiting at its hold point.
    pub probe_waiting: u32,
    /// The makings of earlier heights' states waiting at their hold point.
    pub past_states_waiting: u32,
}

/// For tests only: the pool work waiting at its hold point, and the block work ended.
#[doc(hidden)]
#[napi]
pub fn test_holds() -> TestHolds {
    let (answers_waiting, _) = hold::counts(hold::Work::Answers);
    let (block_jobs_waiting, block_jobs_done) = hold::counts(hold::Work::BlockJobs);
    let (builds_waiting, _) = hold::counts(hold::Work::Builds);
    let (probe_waiting, _) = hold::counts(hold::Work::Probe);
    let (past_states_waiting, _) = hold::counts(hold::Work::PastStates);
    TestHolds {
        answers_in_flight: ANSWERS_IN_FLIGHT.load(Ordering::SeqCst) as u32,
        answers_waiting: answers_waiting as u32,
        block_jobs_waiting: block_jobs_waiting as u32,
        block_jobs_done: block_jobs_done as f64,
        builds_waiting: builds_waiting as u32,
        probe_waiting: probe_waiting as u32,
        past_states_waiting: past_states_waiting as u32,
    }
}

/// For tests only, in a process of its own and before the build pool is made: every build thread's lowering of its
/// priority fails, as on a system that refuses it, so that the warning a build then carries can be seen.
#[doc(hidden)]
#[napi]
pub fn test_refuse_lowering() {
    pools::refuse_lowering();
}

/// What V8 is told of the tables' memory, for tests only.
#[doc(hidden)]
#[napi(object)]
pub struct TestExternalMemory {
    /// V8's count of the external memory it was told of in this process, as `napi_adjust_external_memory` returns it
    /// when told of no change. Node's own buffers move it too.
    pub told: f64,
    /// The bytes the add-on told V8 of for the tables it holds now.
    pub reported: f64,
}

/// For tests only: what V8 is told of the tables' memory. A table's registration raises both counts by the table's
/// bytes, its release lowers them by as many.
#[doc(hidden)]
#[napi]
pub fn test_external_memory(env: Env) -> Result<TestExternalMemory> {
    let reported: i64 = tables().values().map(|entry| entry.bytes).sum();
    Ok(TestExternalMemory {
        told: env.adjust_external_memory(0)? as f64,
        reported: reported as f64,
    })
}
