//! A column block compiled on a device ([`super::Device::compile`]) and how the shared layer serves it.
//!
//! A device that compiles gives back the block's two public masks and its compiled matrix, read to the host, and the
//! block's cells and matrix left on the device ([`Built`]). The shared layer makes the block's compiled state on the
//! host from those parts (vendored patch 0007, `NativePreprocessed::from_two_mask_parts`), so the block is a
//! [`ServedBlock`] like any other: the CPU's fallback, answers at earlier heights and the masks file
//! read it as they read a block compiled on the CPU, and its bytes are the CPU's. The copy left on the device is kept
//! with the table ([`Residents`]) until the step that serves the block puts it in place on the device
//! ([`super::Device::install`]), with no copy from the host; it is freed then, or once its block is gone or replaced.
//!
//! What a compile holds on the device counts against the memory budget ([`BuildFootprint`]): its working bytes while
//! it runs, its block's bytes until the block is installed or dropped.

use super::ops::KEY_WORDS;
use super::prep::BuildPrep;
use crate::table::{BlockTiming, ServedBlock};
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::profile::RING;
use reinspiring::native::NativePreprocessed;
use std::any::Any;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// Column blocks a table's build compiles on a device at once ([`crate::Table::build`] on a backend that compiles)
/// when the build runs off the build pool, as a server's start does before anything is answered: each on a thread of
/// the build's own, a submission of its own on the device.
pub const BUILD_COMPILES_AT_ONCE: usize = 4;

/// Column blocks a build on the build pool (a rebuild or a split while the tables answer) compiles on a device at
/// once: one at a time, so that the calls the device answers meanwhile wait about as long as during a build on the CPU.
pub const BUILD_POOL_COMPILES_AT_ONCE: usize = 1;

/// The count a test or a measurement set in place of both; 0 when none is set.
static BUILD_COMPILES_SET: AtomicUsize = AtomicUsize::new(0);

/// For tests and measurements only: every build compiles `count` blocks on a device at once from now on, in the whole
/// process, whatever pool it runs on; 0 gives [`BUILD_COMPILES_AT_ONCE`] and [`BUILD_POOL_COMPILES_AT_ONCE`] back.
#[doc(hidden)]
pub fn set_build_compiles_at_once(count: usize) {
    BUILD_COMPILES_SET.store(count, Ordering::SeqCst);
}

/// Column blocks a build compiles on a device at once now: on the build pool, or elsewhere.
pub(crate) fn build_compiles_at_once(on_build_pool: bool) -> usize {
    match BUILD_COMPILES_SET.load(Ordering::SeqCst) {
        0 if on_build_pool => BUILD_POOL_COMPILES_AT_ONCE,
        0 => BUILD_COMPILES_AT_ONCE,
        set => set,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What a device is given to compile one column block.
pub struct BlockBuild<'a> {
    /// The block's index in its table.
    pub index: usize,
    /// The table's rows.
    pub rows: usize,
    /// The block's cells, `rows × RING`, column-major: cell (row, col) at `col * rows + row`.
    pub cells: &'a [u16],
    /// The constant tables of the table's shape ([`BuildPrep::for_rows`]), made once a shape by the shared layer.
    pub prep: &'a BuildPrep,
}

/// A column block compiled on a device: what the device read back to the host, and its copy left on the device.
pub struct Built {
    /// The first public mask: [`RING`] words, each below q (upstream's `NativePreprocessed::mask`).
    pub mask: Vec<u64>,
    /// The second public mask: [`RING`] words, each below q (`NativePreprocessed::other_mask`).
    pub other_mask: Vec<u64>,
    /// The compiled matrix: [`RING`] rows of [`KEY_WORDS`] centred signed 32-bit words, row-major, the words
    /// [`super::words`] gives for the same block compiled on the CPU.
    pub matrix: Vec<i32>,
    /// The device's own time for the compile, in milliseconds, when it can tell.
    pub device_ms: Option<f64>,
    /// The block's cells and compiled matrix on the device, in the layout [`super::Device::install`] puts in place from:
    /// freed when dropped. Only the `install` of the device that made it is given it.
    pub resident: Box<dyn Any + Send + Sync>,
}

/// What one column block's compile takes on a device, for the memory budget.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BuildFootprint {
    /// Bytes the compile holds while it runs, besides its block's (a builder's working buffers).
    pub working: u64,
    /// Bytes of the block's copy left on the device ([`Built::resident`]), held from the compile until the block is
    /// installed or dropped.
    pub block: u64,
}

/// The compiles of a device backend since it was opened: for tests and measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CompileCounts {
    /// Blocks compiled on the device, their state made from the parts read back.
    pub compiled: u64,
    /// Blocks the device was asked to compile that the CPU compiled instead (a failure, no room, a lost device).
    pub fell_back: u64,
    /// Blocks put in place on the device from their compile's copy there, with no copy from the host.
    pub installed: u64,
    /// Submissions those installs made.
    pub submissions: u64,
}

/// Bytes counted against the memory budget until dropped.
pub(super) struct Reserved {
    count: Arc<Mutex<u64>>,
    bytes: u64,
}

impl Reserved {
    /// Moves `bytes` of this reservation into one of their own.
    pub(super) fn split(&mut self, bytes: u64) -> Reserved {
        let bytes = bytes.min(self.bytes);
        self.bytes -= bytes;
        Reserved {
            count: self.count.clone(),
            bytes,
        }
    }
}

impl Drop for Reserved {
    fn drop(&mut self) {
        let mut count = lock(&self.count);
        *count = count.saturating_sub(self.bytes);
    }
}

/// What a device backend keeps for the compiles on its device: the constant tables by table shape, the bytes its
/// compiles and their blocks hold, why the probe refused its compiles, the test switch that sends every compile to the
/// CPU, and the counts.
#[derive(Default)]
pub(super) struct Builds {
    preps: Mutex<HashMap<usize, Arc<BuildPrep>>>,
    /// Bytes reserved by compiles under way and by blocks compiled and not installed.
    building: Arc<Mutex<u64>>,
    /// Why the device compiles no block in this process: its compile of the probe's block failed or differed from the
    /// CPU's.
    pub(super) refused: Mutex<Option<String>>,
    /// For tests only: every compile is the CPU's.
    pub(super) on_cpu: AtomicBool,
    pub(super) counts: Mutex<CompileCounts>,
}

impl Builds {
    /// Why the device compiles no block in this process, if the probe refused its compiles.
    pub(super) fn refused(&self) -> Option<String> {
        lock(&self.refused).clone()
    }

    /// Bytes reserved by compiles under way and blocks compiled and not installed.
    pub(super) fn bytes(&self) -> u64 {
        *lock(&self.building)
    }

    /// Counts `bytes` against the budget until the reservation is dropped. The caller checked the room.
    pub(super) fn reserve(&self, bytes: u64) -> Reserved {
        *lock(&self.building) += bytes;
        Reserved {
            count: self.building.clone(),
            bytes,
        }
    }

    /// The constant tables of a table of `rows` rows, made at their first use and kept.
    pub(super) fn prep(&self, rows: usize) -> Result<Arc<BuildPrep>, String> {
        if let Some(prep) = lock(&self.preps).get(&rows) {
            return Ok(prep.clone());
        }
        // Made outside the lock: another shape's compile does not wait for it.
        let prep = Arc::new(BuildPrep::for_rows(rows).map_err(|e| {
            format!("the constant tables of a {rows}-row table were not made ({e})")
        })?);
        Ok(lock(&self.preps).entry(rows).or_insert(prep).clone())
    }
}

/// One block compiled on the device and not installed: its copy there, and the budget's reservation of it.
struct Resident {
    block: Weak<ServedBlock>,
    index: usize,
    /// A step of the table set the block: a later step that sets its index replaces it before it is installed.
    stepped: bool,
    copy: Box<dyn Any + Send + Sync>,
    _reserved: Reserved,
}

impl Resident {
    fn is(&self, block: &Arc<ServedBlock>) -> bool {
        std::ptr::eq(self.block.as_ptr(), Arc::as_ptr(block))
    }

    fn gone(&self) -> bool {
        self.block.strong_count() == 0
    }
}

/// A block's copy on the device, taken to be installed: dropped (the device's buffers freed) once it is.
pub(super) struct Taken(Resident);

impl Taken {
    pub(super) fn index(&self) -> usize {
        self.0.index
    }

    pub(super) fn copy(&self) -> &(dyn Any + Send + Sync) {
        &*self.0.copy
    }
}

/// The blocks of one table compiled on its device and not installed yet, by the identity of their served block.
#[derive(Default)]
pub(crate) struct Residents(Mutex<Vec<Resident>>);

impl Residents {
    /// Keeps `copy`, the device's copy of `block`, with the reservation of its bytes.
    pub(super) fn add(
        &self,
        block: &Arc<ServedBlock>,
        copy: Box<dyn Any + Send + Sync>,
        reserved: Reserved,
    ) {
        let mut residents = lock(&self.0);
        residents.retain(|r| !r.gone());
        residents.push(Resident {
            block: Arc::downgrade(block),
            index: block.index(),
            stepped: false,
            copy,
            _reserved: reserved,
        });
    }

    /// A step of the table set `blocks`: theirs are marked set; a copy of the same index set by an earlier step (it was
    /// replaced before it was installed) and one whose block is gone are freed.
    pub(super) fn stepped(&self, blocks: &[&Arc<ServedBlock>]) {
        let dropped: Vec<Resident> = {
            let mut residents = lock(&self.0);
            // Replaced: set by an earlier step, and its index set again by this one with another block.
            let replaced =
                |r: &Resident| r.stepped && blocks.iter().any(|b| b.index() == r.index && !r.is(b));
            let (keep, drop): (Vec<Resident>, Vec<Resident>) = std::mem::take(&mut *residents)
                .into_iter()
                .partition(|r| !r.gone() && !replaced(r));
            *residents = keep;
            for resident in residents.iter_mut() {
                if blocks.iter().any(|b| resident.is(b)) {
                    resident.stepped = true;
                }
            }
            drop
        };
        drop(dropped);
    }

    /// Whether the device holds a copy of `block` to install.
    pub(super) fn holds(&self, block: &Arc<ServedBlock>) -> bool {
        lock(&self.0).iter().any(|r| r.is(block))
    }

    /// Takes the device's copy of `block`, if it has one, to install it.
    pub(super) fn take(&self, block: &Arc<ServedBlock>) -> Option<Taken> {
        let mut residents = lock(&self.0);
        let at = residents.iter().position(|r| r.is(block))?;
        Some(Taken(residents.swap_remove(at)))
    }

    /// Frees the copies whose blocks are gone (a compile dropped, a prepared block discarded).
    pub(super) fn prune(&self) {
        let dropped: Vec<Resident> = {
            let mut residents = lock(&self.0);
            let (keep, drop): (Vec<Resident>, Vec<Resident>) = std::mem::take(&mut *residents)
                .into_iter()
                .partition(|r| !r.gone());
            *residents = keep;
            drop
        };
        drop(dropped);
    }
}

/// The served block of a block compiled on a device, from what the device read back: its compiled state made from the
/// masks and the matrix (patch 0007), its cells the very cells the table gave, its masks bytes encoded as the CPU's
/// compile encodes them, its time from `start` (the whole; a device does not split the hints from the packing). Gives
/// the device's copy of the block apart.
pub(super) fn served(
    setup: &NativePublicSetup,
    index: usize,
    cells: &Arc<Vec<u16>>,
    built: Built,
    start: Instant,
) -> Result<(Arc<ServedBlock>, Box<dyn Any + Send + Sync>), String> {
    let Built {
        mask,
        other_mask,
        matrix,
        resident,
        ..
    } = built;
    if matrix.len() != RING * KEY_WORDS {
        return Err(format!(
            "it read back a compiled matrix of {} words, not {RING} × {KEY_WORDS}",
            matrix.len()
        ));
    }
    let pre =
        NativePreprocessed::from_two_mask_parts(setup.packing_setup(), mask, other_mask, matrix)
            .map_err(|e| format!("the parts it read back make no block's state ({e})"))?;
    let block = ServedBlock::from_state(
        setup,
        index,
        cells.clone(),
        pre,
        BlockTiming {
            hints: Duration::ZERO,
            packing: Duration::ZERO,
            total: start.elapsed(),
        },
    )
    .map_err(|e| e.message().to_string())?;
    Ok((Arc::new(block), resident))
}
