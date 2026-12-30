//! A table allocated for a capacity of column blocks, compiled and answered block by block.

use crate::backend::{
    encode_coefficients, AnswerBackend, AnswerFailure, Ask, CpuBackend, TableChange, CPU,
};
use crate::cpu;
use crate::hints::{Candidate, HintCache, HintsInfo, KeptHints};
use crate::lane::Lane;
use crate::past::{CellBefore, PastBlock, PastCall, PastStarted};
use crate::pools::{self, Pool, Witness};
use crate::request::{self, CheckedRequest};
use crate::{Error, ANSWER_MAGIC, MASKS_MAGIC};
use ipir_native_client::wire::{down, encode, packed_len};
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::{native_profile, profile::RING, TableSetup};
use rayon::prelude::*;
use reinspiring::{
    lift_ntt::{LiftContext, PreparedPublicDot},
    native::NativePreprocessed,
};
use std::collections::{BTreeMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

static NEXT_TABLE: AtomicU64 = AtomicU64::new(1);
/// Prepared blocks are numbered in the process, not per table: a number names one prepared block of one table.
static NEXT_PREPARED: AtomicU64 = AtomicU64::new(1);

/// A table of `rows` rows allocated for `capacity` column blocks of [`RING`] columns, of which the first `served`
/// are compiled, answered and published.
///
/// One lock orders everything that reads or changes the table. An answer takes it only to see which compiled blocks
/// it answers with ([`Table::snapshot`]), so it answers with one state of the table even while a block is compiled
/// again; a write takes it to change cells; a block's compile takes it to read the cells it compiles when it is asked
/// for ([`Table::begin_compile`]), then, once compiled, to put the block in place ([`Table::put_compiled`]). So
/// setting a block is atomic for answers: an answer sees a block's old cells with its old compiled state, or its new
/// cells with its new compiled state, never one with the other. Written cells reach answers only when their block is
/// compiled again.
///
/// Every change of what answers see (a block put in place, a set of prepared blocks served) raises the table's
/// generation by one; a snapshot, an answer and the masks carry the generation they were read at, so a caller pairs
/// an answer with the masks that decode it.
///
/// A table is placed on one answer backend when it is built (the first of its placement that takes it), and moves to
/// the CPU for good when that backend fails, when it is told of a change or when it answers; every answer after that
/// carries a warning. The table keeps its CPU state (every block's cells and compiled state) whatever answers it, so
/// the CPU can answer at any moment.
pub struct Table {
    number: u64,
    /// Shared with the work that makes a replaced block's state again ([`Table::start_past`]).
    pub(crate) setup: Arc<NativePublicSetup>,
    growable: bool,
    capacity: usize,
    /// Shared as `setup` is.
    context: Arc<HintContext>,
    placed: RwLock<Placed>,
    /// Preparations begun and not finished ([`Table::begin_prepare`]); they count against the cap with the prepared
    /// blocks kept.
    preparing: Arc<AtomicUsize>,
    /// The table's block work, one piece after another ([`Table::queue_block_work`]).
    lane: Arc<Lane>,
    /// The calls waiting for the CPU's next pass over the table ([`Table::respond_merged`]).
    pub(crate) together: crate::together::Together,
    /// The pool whose threads built it ([`pools::current`] when it was built).
    built_on: Pool,
    /// Why the device did not compile a block of the build (the CPU did).
    build_warnings: Vec<String>,
    state: RwLock<State>,
}

/// The backend that answers a table, and why it is not the first of the table's placement, if it is not.
struct Placed {
    backend: Arc<dyn AnswerBackend>,
    reason: Option<String>,
    /// Set when the table moved to the CPU because its backend failed: the warning every answer carries since.
    failed: Option<String>,
    /// The backend the table failed on, while the table may be placed on it again ([`PLACE_AGAIN`]).
    home: Option<Arc<dyn AnswerBackend>>,
    /// Times the table was placed on `home` again since `home` last answered one of its calls.
    tries: u32,
    /// Set at a step after a failure: the table's next call places it on `home` again.
    again: bool,
}

/// How many times in a row a table whose device failed is placed on it again, one try at each of its steps, before the
/// CPU answers it for good (until it is rebuilt). A call the device answers resets the count.
pub const PLACE_AGAIN: u32 = 3;

/// The query polynomials prepared for the hints, as upstream's build prepares them once per table.
struct HintContext {
    lift: LiftContext,
    polys: PreparedPublicDot,
    /// One block's exact hints, kept for the next compile of that block ([`crate::hints`]).
    kept: HintCache,
}

struct State {
    slots: Vec<Slot>,
    served: usize,
    /// Raised by every change of what answers see; 1 after the build.
    generation: u64,
    /// Blocks compiled aside by [`Table::prepare_block`], by number, until [`Table::serve`] or [`Table::discard`], or
    /// until a block of theirs is served from other cells. With the preparations begun, at most the table's capacity.
    prepared: BTreeMap<u64, Prepared>,
}

/// A block compiled aside: the block's index, the count of writes to it its cells started from, and the block; with
/// what the caller should know when it is served (why a device did not compile it).
struct Prepared {
    base: u64,
    block: Arc<ServedBlock>,
    warnings: Vec<String>,
}

/// One column block: its cells as written, and the compiled block answers use.
struct Slot {
    /// Column-major, `rows × RING`. Shared with the compiled block until a write copies it.
    cells: Arc<Vec<u16>>,
    /// Counts the changes of this block's cells (writes, prepared blocks served).
    version: u64,
    /// The count of changes the served block's cells were taken at: a compile of older cells never replaces it.
    served_version: u64,
    served: Option<Arc<ServedBlock>>,
}

/// A compiled column block, as answers use it: its cells and its compiled state. Read only, shared by the answers in
/// flight; a block compiled again replaces it in the table, and it is freed when the last answer using it ends.
pub struct ServedBlock {
    index: usize,
    rows: usize,
    cells: Arc<Vec<u16>>,
    /// Shared with the [`PastBlock`] that keeps it once the block is replaced, whose cells are let go.
    pre: Arc<NativePreprocessed>,
    masks: Vec<u8>,
    timing: BlockTiming,
    /// The block's exact hints, from its compile on the CPU until the step that serves it takes them
    /// ([`crate::hints`]); a block that is never served drops them with itself.
    hints: Mutex<Option<Candidate>>,
}

/// How long a block's compile took: its hints, its packing (mask trace and matrix compilation), and the whole.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BlockTiming {
    pub hints: Duration,
    pub packing: Duration,
    pub total: Duration,
}

/// A block's compiled matrix as signed words: `rows × cols`, row-major, each entry centred modulo q, with the signed
/// width of its widest entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatrixWords {
    pub rows: usize,
    pub cols: usize,
    pub width: u32,
    pub words: Vec<i32>,
}

impl ServedBlock {
    /// The block's index in its table.
    pub fn index(&self) -> usize {
        self.index
    }

    pub fn rows(&self) -> usize {
        self.rows
    }

    /// Columns of the block ([`RING`]).
    pub fn width(&self) -> usize {
        self.cells.len() / self.rows
    }

    /// The block's cells as compiled, column-major: cell (row, col) of the block is `cells()[col * rows + row]`.
    pub fn cells(&self) -> &[u16] {
        &self.cells
    }

    /// The block's published masks, with no header: its first mask, then its second ([`crate::BLOCK_MASKS_BYTES`]).
    pub fn masks(&self) -> &[u8] {
        &self.masks
    }

    pub fn timing(&self) -> BlockTiming {
        self.timing
    }

    /// Upstream's compiled state of the block.
    pub fn preprocessed(&self) -> &NativePreprocessed {
        &self.pre
    }

    /// The compiled state, to keep it without the block's cells ([`PastBlock`]).
    pub(crate) fn shared_state(&self) -> Arc<NativePreprocessed> {
        self.pre.clone()
    }

    /// Block `index` of a table of `setup`, from `cells` and its compiled state `pre` made elsewhere than by the
    /// table's compile (on a device, from the parts it read back): its published masks encoded from `pre` as the
    /// table's compile encodes them.
    pub(crate) fn from_state(
        setup: &NativePublicSetup,
        index: usize,
        cells: Arc<Vec<u16>>,
        pre: NativePreprocessed,
        timing: BlockTiming,
    ) -> Result<Self, Error> {
        let rows = setup.profile().rows();
        if cells.len() != rows * RING {
            return Err(Error::failed(format!(
                "block {index} of a {rows}-row table has {} cells",
                cells.len()
            )));
        }
        let masks = published_masks_of(setup, &pre)?;
        Ok(Self {
            index,
            rows,
            cells,
            pre: Arc::new(pre),
            masks,
            timing,
            hints: Mutex::new(None),
        })
    }

    /// The hints its compile left with it, taken: the step that serves the block gives them to its table.
    fn take_hints(&self) -> Option<Candidate> {
        lock(&self.hints).take()
    }

    /// The block's compiled matrix as signed 32-bit words (`NativePreprocessed::matrix()`, then `to_compiled()`,
    /// centred), whatever width the host stores it in. Fails if an entry does not fit 32 bits.
    pub fn matrix_words(&self) -> Result<MatrixWords, Error> {
        let width = self.pre.matrix_magnitude_bits();
        let matrix = self.pre.matrix().to_compiled();
        let q = matrix.q as i128;
        let words = matrix
            .data
            .iter()
            .map(|&x| {
                let x = x as i128;
                let centred = if x >= q / 2 { x - q } else { x };
                i32::try_from(centred).map_err(|_| {
                    Error::failed(format!(
                        "a compiled matrix entry of block {} does not fit 32 bits",
                        self.index
                    ))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(MatrixWords {
            rows: matrix.rows,
            cols: matrix.cols,
            width,
            words,
        })
    }
}

/// A call made to a table ([`Table::ask`]): the served blocks it is answered with, and what the table's backend keeps
/// for it until it is answered (a device keeps those blocks for it); dropped once the call is answered.
pub struct AskedCall {
    snapshot: Snapshot,
    ask: Ask,
}

impl AskedCall {
    /// The served blocks the call is answered with ([`Table::respond_at`]).
    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    /// Whether a device should answer the call: it is queued for a thread that waits on the device, else for the
    /// CPU's pool.
    pub fn on_device(&self) -> bool {
        self.ask.on_device
    }
}

/// The served blocks of a table at one moment ([`Table::snapshot`]): the state an answer that starts now answers
/// with, however long it waits to run, and the masks that decode its answers.
#[derive(Clone)]
pub struct Snapshot {
    table: u64,
    generation: u64,
    setup_id: [u8; 32],
    blocks: Vec<Arc<ServedBlock>>,
}

impl Snapshot {
    /// The served blocks, in order.
    pub fn blocks(&self) -> &[Arc<ServedBlock>] {
        &self.blocks
    }

    /// The table's generation at that moment.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// A served block's published masks at that moment ([`crate::BLOCK_MASKS_BYTES`], no header).
    pub fn block_masks(&self, index: usize) -> Result<Vec<u8>, Error> {
        self.blocks
            .get(index)
            .map(|block| block.masks.clone())
            .ok_or_else(|| {
                Error::invalid(format!(
                    "block {index} is not served: the table serves blocks 0 to {}",
                    self.blocks.len() - 1
                ))
            })
    }

    /// The table's published masks file at that moment, as upstream's `NativePublished::to_bytes` writes it: the
    /// magic, the setup identifier, every served block's first mask, then every one's second mask.
    pub fn published_masks(&self) -> Vec<u8> {
        let half = self.blocks[0].masks.len() / 2;
        let mut out = Vec::with_capacity(36 + self.blocks.len() * 2 * half);
        out.extend(MASKS_MAGIC);
        out.extend(self.setup_id);
        for block in &self.blocks {
            out.extend(&block.masks[..half]);
        }
        for block in &self.blocks {
            out.extend(&block.masks[half..]);
        }
        out
    }
}

/// A run of cells along one row, from column `col` of the table (cell i at column `col + i`).
#[derive(Clone, Copy, Debug)]
pub struct Run<'a> {
    pub row: usize,
    pub col: usize,
    pub cells: &'a [u16],
}

/// A block compiled aside by [`Table::prepare_block`], not served yet.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedBlock {
    /// The number [`Table::serve`] and [`Table::discard`] take, unique in the process: another table has no prepared
    /// block of this number.
    pub id: u64,
    /// The number of the table it was prepared for ([`Table::number`]).
    pub table: u64,
    pub index: usize,
    /// The block's published masks once it is served ([`crate::BLOCK_MASKS_BYTES`]).
    pub masks: Vec<u8>,
    pub timing: BlockTiming,
    /// For each run given, in order, the cells it replaced: those under it in the cells it was written over (the
    /// block's as written when it was prepared, or the cells given), before any run of the preparation was written. A
    /// caller that answers at earlier heights keeps them, the values to take back to.
    pub replaced: Vec<Vec<u16>>,
}

/// What [`Table::serve`] did.
pub struct ServedSet {
    /// The count of served blocks after it.
    pub served: usize,
    /// The table's generation after it.
    pub generation: u64,
    /// The indexes served, in increasing order.
    pub indexes: Vec<usize>,
    /// The compiled blocks they replaced (none for a block served for the first time), handed back to the caller.
    pub previous: Vec<Arc<ServedBlock>>,
    /// The other prepared blocks of the blocks served, which could no longer be served (their cells changed): dropped,
    /// by number.
    pub dropped: Vec<u64>,
    /// What the caller should know: the backend panicked when told of the set, and the CPU answers from now on; or why
    /// a device did not compile a block of the set when it was prepared (the CPU did).
    pub warnings: Vec<String>,
}

/// One state of a table, as an answer sees it: the compiled blocks served when it was taken, and the table's
/// generation then.
pub struct TableView<'a> {
    table: &'a Table,
    generation: u64,
    blocks: Vec<Arc<ServedBlock>>,
}

impl TableView<'_> {
    /// The table's generation this state is: an answer made with exactly these blocks is that generation's, and the
    /// masks of that generation decode it.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// The table's number, unique in the process ([`TableChange`] names tables by it).
    pub fn number(&self) -> u64 {
        self.table.number
    }

    pub fn rows(&self) -> usize {
        self.table.rows()
    }

    /// Columns answered: the served blocks' columns.
    pub fn cols(&self) -> usize {
        self.blocks.len() * RING
    }

    /// The served blocks, in order.
    pub fn blocks(&self) -> &[Arc<ServedBlock>] {
        &self.blocks
    }

    /// The table's public setup (at the capacity's width; its identifier does not depend on the width).
    pub fn setup(&self) -> &NativePublicSetup {
        &self.table.setup
    }
}

/// What [`Table::compile_block`] (or [`Table::put_compiled`]) did.
pub struct CompiledBlock {
    pub index: usize,
    /// The block's published masks now served ([`crate::BLOCK_MASKS_BYTES`]).
    pub masks: Vec<u8>,
    /// The count of served blocks after the compile.
    pub served: usize,
    /// The table's generation after the compile.
    pub generation: u64,
    /// True when later cells of the block were served while it compiled: it was dropped, and `masks` are those of the
    /// block served now.
    pub dropped: bool,
    pub timing: BlockTiming,
    /// The compiled block this one replaced, handed back to the caller, who keeps it or drops it.
    pub previous: Option<Arc<ServedBlock>>,
    /// What the caller should know: the backend panicked when told of the block, and the CPU answers from now on; or
    /// why a device did not compile the block (the CPU did).
    pub warnings: Vec<String>,
}

/// A block's compile, with the block's cells as written when it was asked for ([`Table::begin_compile`]). Compiled by
/// [`Table::compile_aside`] on any thread, then put in place by [`Table::put_compiled`].
#[must_use = "a compile does nothing until it is compiled and put in place"]
pub struct CompileJob {
    table: u64,
    index: usize,
    cells: Arc<Vec<u16>>,
    version: u64,
}

impl CompileJob {
    /// The block it compiles.
    pub fn index(&self) -> usize {
        self.index
    }
}

/// A block compiled by [`Table::compile_aside`], not in place yet: [`Table::put_compiled`] puts it there.
#[must_use = "a compiled block is served only once it is put in place"]
pub struct CompiledAside {
    table: u64,
    version: u64,
    block: Arc<ServedBlock>,
    /// Why a device did not compile the block, said when it is put in place.
    warnings: Vec<String>,
}

/// A block's preparation, with its cells taken when it was asked for ([`Table::begin_prepare`]): the block's cells as
/// written then, or the cells given, with the runs given written over them, all copied. Compiled and kept by
/// [`Table::finish_prepare`] on any thread.
#[must_use = "a preparation does nothing until it is finished"]
pub struct PrepareJob {
    table: u64,
    index: usize,
    /// The block's cells as written at the call, when no cells were given.
    base: Option<Arc<Vec<u16>>>,
    /// The cells given, copied.
    cells: Option<Vec<u16>>,
    /// The runs given, copied: (row, column in the block, cells).
    runs: Vec<(usize, usize, Vec<u16>)>,
    version: u64,
    /// Its place under the table's cap of prepared blocks, given back when it is finished or dropped.
    _reservation: Reservation,
}

/// A preparation counted against its table's cap until it is dropped.
struct Reservation(Arc<AtomicUsize>);

impl Drop for Reservation {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A call's answers, laid end to end in the order of its requests.
pub struct Answers {
    pub bytes: Vec<u8>,
    pub count: usize,
    /// The table's generation the answers were made at: the masks of that generation decode them.
    pub generation: u64,
    /// The backend that answered.
    pub backend: String,
    /// What the caller should know, such as a backend that failed and the CPU that answered instead.
    pub warnings: Vec<String>,
    /// The device's own time for the call, in milliseconds, when its backend times calls (the timing code only): from
    /// the start of the unpacking to the end of the packing.
    pub device_ms: Option<f64>,
    /// A change of the table's placement this call made or met, said once: the table moved to the CPU after its device
    /// failed, or was placed on the device again. The warnings of the answers after it repeat the state, not this.
    pub placement: Option<String>,
}

/// What a table is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableInfo {
    pub number: u64,
    pub rows: usize,
    pub capacity: usize,
    pub served: usize,
    /// The table's generation: raised by every change of what answers see.
    pub generation: u64,
    pub setup_id: [u8; 32],
    pub backend: String,
    /// Why the table is not on the first backend of its placement (the process's backend, unless the build named
    /// another): the backends that did not take it, or the one that failed, and why.
    pub backend_reason: Option<String>,
    /// Bytes the backend holds on its device for the table (0 on the CPU): the same from the build to the release.
    pub device_bytes: u64,
    /// Whether the table can gain blocks (its setup does not hash the column count).
    pub growable: bool,
    /// Bytes of the cells allocated for the whole capacity (pages the operating system commits as they are written).
    pub cells_bytes: usize,
    /// Bytes of the served blocks' compiled state.
    pub packing_bytes: usize,
    /// Blocks whose cells were written since they were last compiled (or, past the served ones, ever written).
    pub pending: Vec<usize>,
    /// Blocks compiled aside and not served yet: (number, index), by number.
    pub prepared: Vec<(u64, usize)>,
    /// The pool that built it: the build pool when it was built on one of its threads, the main pool otherwise.
    pub pool: Pool,
}

impl Table {
    /// Allocates a table of `rows` rows for `capacity` column blocks, and compiles and serves `blocks`: the cells of
    /// its first blocks, each `rows × RING` column-major (cell (row, col) of a block at `col * rows + row`), at least
    /// one and at most `capacity`. The other blocks' cells are zeros. Returns the table and each served block's masks.
    /// The table is answered by `backend`, or by the CPU when `backend` does not take it.
    ///
    /// Runs on the current rayon pool: called inside `ThreadPool::install`, or in a job of [`pools::spawn_build`], all
    /// of its work on the CPU stays in that pool. The table is placed before its blocks are compiled: when its backend
    /// compiles blocks on its device, the device compiles them, asked from threads of the build's own while the calling
    /// thread waits (four at once, or one at a time on the build pool), and puts each in place there as it comes; a block the device does not compile is
    /// the CPU's, on the calling thread's pool, and [`Table::build_warnings`] says why.
    pub fn build(
        rows: usize,
        capacity: usize,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        Self::build_placed_with(rows, capacity, blocks, &with_cpu(backend), None)
    }

    /// [`Table::build`], noting in `witness` the threads that compiled the blocks' hints. For tests only.
    #[doc(hidden)]
    pub fn build_witnessed(
        rows: usize,
        capacity: usize,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
        witness: &Witness,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        Self::build_placed_with(rows, capacity, blocks, &with_cpu(backend), Some(witness))
    }

    /// As [`Table::build`], placed on the first backend of `placement` that takes the table ([`AnswerBackend::open`]).
    /// When none does, the build is refused ([`crate::ErrorKind::Unavailable`]) with each one's reason; a placement
    /// that ends with the CPU always places the table.
    pub fn build_placed(
        rows: usize,
        capacity: usize,
        blocks: Vec<Vec<u16>>,
        placement: &[Arc<dyn AnswerBackend>],
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        Self::build_placed_with(rows, capacity, blocks, placement, None)
    }

    fn build_placed_with(
        rows: usize,
        capacity: usize,
        blocks: Vec<Vec<u16>>,
        placement: &[Arc<dyn AnswerBackend>],
        witness: Option<&Witness>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        if capacity == 0 {
            return Err(Error::invalid(
                "a table is allocated for at least one column block",
            ));
        }
        let cols = capacity
            .checked_mul(RING)
            .ok_or_else(|| Error::invalid("a table's capacity is too large"))?;
        let setup = TableSetup::new(rows, cols)
            .map_err(|e| {
                Error::invalid(format!(
                    "a table of {rows} rows cannot be allocated for {capacity} column blocks: {e}"
                ))
            })?
            .into_native();
        Self::assemble(setup, true, blocks, placement, witness)
    }

    /// [`Table::build_on_setup`] on upstream's `NativePublicSetup::new` of the profile at `rows × cols`, with `seed`
    /// and `snapshot`, as earlier servers of this scheme made their setups. For comparisons only.
    #[doc(hidden)]
    pub fn build_on_upstream_setup(
        rows: usize,
        cols: usize,
        seed: [u8; 32],
        snapshot: [u8; 32],
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        let profile = native_profile(rows, cols).map_err(Error::invalid)?;
        Self::build_on_setup(
            NativePublicSetup::new(profile, seed, snapshot),
            blocks,
            backend,
        )
    }

    /// A table on an upstream setup chosen by the caller (`NativePublicSetup::new` with a seed and a snapshot, as
    /// earlier servers of this scheme made them), whose identifier hashes the column count: its capacity is the setup's
    /// width, all served, and it cannot grow. For comparing this table's bytes with another server's on the same setup only.
    #[doc(hidden)]
    pub fn build_on_setup(
        setup: NativePublicSetup,
        blocks: Vec<Vec<u16>>,
        backend: Arc<dyn AnswerBackend>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        let capacity = setup.profile().cols() / setup.profile().packing().d();
        if blocks.len() != capacity {
            return Err(Error::invalid(format!(
                "a table on a fixed setup serves all of its {capacity} blocks, got {}",
                blocks.len()
            )));
        }
        Self::assemble(setup, false, blocks, &with_cpu(backend), None)
    }

    fn assemble(
        setup: NativePublicSetup,
        growable: bool,
        blocks: Vec<Vec<u16>>,
        placement: &[Arc<dyn AnswerBackend>],
        witness: Option<&Witness>,
    ) -> Result<(Self, Vec<Vec<u8>>), Error> {
        if placement.is_empty() {
            return Err(Error::invalid(
                "a table is placed on at least one answer backend",
            ));
        }
        let p = setup.profile();
        let (rows, d) = (p.rows(), p.packing().d());
        let capacity = p.cols() / d;
        if !p.is_two_mask() || p.published_mask_bits() == 64 || d != RING {
            return Err(Error::invalid(
                "a table needs the two-mask profile with rounded masks of ipir-sp-1",
            ));
        }
        if rows * p.cols() > 1 << 30 {
            return Err(Error::invalid(
                "a table holds at most 2^30 cells of 16 bits",
            ));
        }
        if blocks.is_empty() || blocks.len() > capacity {
            return Err(Error::invalid(format!(
                "a table allocated for {capacity} column blocks is built with 1 to {capacity} blocks of cells, got {}",
                blocks.len()
            )));
        }
        let block_len = rows * d;
        if let Some((index, block)) = blocks
            .iter()
            .enumerate()
            .find(|(_, block)| block.len() != block_len)
        {
            return Err(Error::invalid(format!(
                "a column block of a {rows}-row table is {block_len} cells, block {index} has {}",
                block.len()
            )));
        }
        check_plaintexts(&setup, blocks.iter().flatten().copied())?;
        let context = Arc::new(HintContext::new(&setup)?);
        let served = blocks.len();
        let mut slots: Vec<Slot> = blocks
            .into_iter()
            .map(|cells| Slot {
                cells: Arc::new(cells),
                version: 0,
                served_version: 0,
                served: None,
            })
            .collect();
        slots.extend((served..capacity).map(|_| Slot {
            cells: Arc::new(vec![0u16; block_len]),
            version: 0,
            served_version: 0,
            served: None,
        }));
        let number = NEXT_TABLE.fetch_add(1, Ordering::Relaxed);
        // Placed before its blocks are compiled: a backend whose device compiles blocks compiles the build's.
        let placed = place(number, rows, capacity, placement)?;
        let backend = placed.backend.clone();
        let built = compile_build(
            number,
            &setup,
            &context,
            &backend,
            capacity,
            &slots[..served],
            witness,
        )
        .inspect_err(|_| {
            // Nothing of a build that failed is left on its backend.
            let _ = catch_unwind(AssertUnwindSafe(|| {
                backend.changes(number, &[TableChange::Released])
            }));
        })?;
        let compiled = built.blocks;
        let masks = compiled.iter().map(|block| block.masks.clone()).collect();
        let table = Self {
            number,
            setup: Arc::new(setup),
            growable,
            capacity,
            context,
            placed: RwLock::new(placed),
            preparing: Arc::new(AtomicUsize::new(0)),
            lane: Lane::new(),
            together: Default::default(),
            built_on: pools::current(),
            build_warnings: built.warnings,
            state: RwLock::new(State {
                slots: Vec::new(),
                served: 0,
                generation: 1,
                prepared: BTreeMap::new(),
            }),
        };
        {
            let mut state = table.write_state();
            state.slots = slots;
            for block in &compiled {
                state.slots[block.index].served = Some(block.clone());
                table
                    .context
                    .kept
                    .served(block.index, &block.cells, block.take_hints());
            }
            state.served = served;
            // What the backend was not told yet: the whole build, or, on a device that compiled blocks of it, the blocks
            // the CPU compiled (the build and the device's blocks were told as they came).
            let mut changes = Vec::with_capacity(served + 2);
            if !built.told_built {
                changes.push(TableChange::Built { rows, capacity });
            }
            changes.extend(
                compiled
                    .iter()
                    .zip(&built.told)
                    .filter(|(_, &told)| !told)
                    .map(|(block, _)| TableChange::BlockCompiled { block }),
            );
            changes.push(TableChange::Served { blocks: served });
            if table.notify(&changes).is_some() {
                return Err(Error::failed(format!(
                    "the {} backend panicked when told of the new table",
                    backend.name()
                )));
            }
        }
        Ok((table, masks))
    }

    /// The table's number, unique in the process.
    pub fn number(&self) -> u64 {
        self.number
    }

    /// What the caller of the build should know: why the device of the table's backend did not compile a block of the
    /// build (the CPU did), a block at a time, in the blocks' order.
    pub fn build_warnings(&self) -> &[String] {
        &self.build_warnings
    }

    pub fn rows(&self) -> usize {
        self.setup.profile().rows()
    }

    /// Column blocks allocated.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Column blocks served: the first ones.
    pub fn served(&self) -> usize {
        self.read_state().served
    }

    /// The setup identifier every request, answer and masks file of the table carries.
    pub fn setup_id(&self) -> [u8; 32] {
        self.setup.id()
    }

    /// The name of the backend that answers the table now.
    pub fn backend(&self) -> String {
        self.read_placed().backend.name().to_string()
    }

    /// The backend that answers the table now.
    fn current_backend(&self) -> Arc<dyn AnswerBackend> {
        self.read_placed().backend.clone()
    }

    /// Moves the table to the CPU after `failed` failed, if it is still on it ([`Table::fall_back_held`]), under the
    /// table's lock, so that no change reaches the failed backend after its release. Gives the change of placement.
    fn fall_back(
        &self,
        failed: &Arc<dyn AnswerBackend>,
        reason: String,
        warning: String,
    ) -> Option<String> {
        let _state = self.write_state();
        self.fall_back_held(failed, reason, warning)
    }

    /// As [`Table::fall_back`], for a caller that holds the table's write lock: the CPU answers the table, `reason`
    /// says why in [`TableInfo::backend_reason`], every answer carries `warning` meanwhile, and `failed` is told that
    /// the table is gone from it (it frees the table's device memory). The table is placed on `failed` again at its
    /// next step, unless that was its [`PLACE_AGAIN`]th try in a row or the backend's device was lost; otherwise the
    /// CPU answers it for good. Gives the change of placement, said once (`Answers::placement`).
    fn fall_back_held(
        &self,
        failed: &Arc<dyn AnswerBackend>,
        reason: String,
        warning: String,
    ) -> Option<String> {
        let mut placed = self.write_placed();
        if !std::ptr::addr_eq(Arc::as_ptr(&placed.backend), Arc::as_ptr(failed)) {
            return None;
        }
        let old = std::mem::replace(&mut placed.backend, Arc::new(CpuBackend));
        let name = old.name().to_string();
        let lost = catch_unwind(AssertUnwindSafe(|| old.lost())).unwrap_or(None);
        let (until, again) = match (&lost, placed.tries < PLACE_AGAIN) {
            (Some(lost), _) => (
                format!("until the process restarts: its device was lost ({lost})"),
                false,
            ),
            (None, true) => (
                format!(
                    "until the table's next step, when it is placed on the {name} backend again (try {} of {PLACE_AGAIN})",
                    placed.tries + 1
                ),
                true,
            ),
            (None, false) => (
                format!("for good, until it is rebuilt: it failed {PLACE_AGAIN} times in a row after it was placed again"),
                false,
            ),
        };
        placed.reason = Some(format!("{reason} ({until})"));
        placed.failed = Some(warning);
        placed.home = again.then(|| old.clone());
        placed.again = false;
        drop(placed);
        // A backend that panics again when told of the release has nothing more of the table to lose.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            old.changes(self.number, &[TableChange::Released])
        }));
        Some(format!(
            "the {name} backend failed: the CPU answers this table {until}"
        ))
    }

    /// Places the table on the backend it failed on again, when a step since asked for it: the backend takes the table
    /// ([`AnswerBackend::open`]) and is told of every served block, outside the table's lock but for that telling. A
    /// refusal counts as a failed try. Gives the change of placement, if one was made or failed.
    fn place_again(&self) -> Option<String> {
        let home = {
            let mut placed = self.write_placed();
            if !std::mem::take(&mut placed.again) {
                return None;
            }
            placed.home.clone()?
        };
        let name = home.name().to_string();
        let tried = |placed: &mut Placed, why: String| -> Option<String> {
            placed.tries += 1;
            if placed.tries >= PLACE_AGAIN {
                placed.home = None;
                Some(format!(
                    "the {name} backend did not take the table again ({why}): the CPU answers this table for good, until \
                     it is rebuilt"
                ))
            } else {
                Some(format!(
                    "the {name} backend did not take the table again ({why}): the CPU answers this table until its next \
                     step"
                ))
            }
        };
        let rows = self.rows();
        let opened = catch_unwind(AssertUnwindSafe(|| {
            home.open(self.number, rows, self.capacity)
        }))
        .unwrap_or_else(|_| Err(crate::AnswerFailure("it panicked".to_string())));
        if let Err(failure) = opened {
            return tried(&mut self.write_placed(), failure.0);
        }
        let state = self.write_state();
        let mut placed = self.write_placed();
        let still = placed
            .home
            .as_ref()
            .is_some_and(|h| std::ptr::addr_eq(Arc::as_ptr(h), Arc::as_ptr(&home)));
        if !still || placed.backend.name() != CPU {
            drop((state, placed));
            let _ = catch_unwind(AssertUnwindSafe(|| {
                home.changes(self.number, &[TableChange::Released])
            }));
            return None;
        }
        let blocks: Vec<&Arc<ServedBlock>> = state.slots[..state.served]
            .iter()
            .filter_map(|slot| slot.served.as_ref())
            .collect();
        let mut changes = vec![TableChange::Built {
            rows,
            capacity: self.capacity,
        }];
        changes.extend(
            blocks
                .iter()
                .map(|&block| TableChange::BlockCompiled { block }),
        );
        changes.push(TableChange::Served {
            blocks: state.served,
        });
        if catch_unwind(AssertUnwindSafe(|| home.changes(self.number, &changes))).is_err() {
            let _ = catch_unwind(AssertUnwindSafe(|| {
                home.changes(self.number, &[TableChange::Released])
            }));
            return tried(
                &mut placed,
                "it panicked when told of the table".to_string(),
            );
        }
        placed.tries += 1;
        placed.backend = home;
        placed.reason = None;
        placed.failed = None;
        Some(format!(
            "the {name} backend answers this table again (try {} of {PLACE_AGAIN} since it failed)",
            placed.tries
        ))
    }

    /// The served blocks now: one state of the table, which a compile or a serve that follows does not change. An
    /// answer started with it ([`Table::respond_at`]) answers with these blocks, however late it runs.
    pub fn snapshot(&self) -> Snapshot {
        let state = self.read_state();
        let blocks = state.slots[..state.served]
            .iter()
            .map(|slot| {
                slot.served
                    .clone()
                    .expect("every block below the served count is compiled")
            })
            .collect();
        Snapshot {
            table: self.number,
            generation: state.generation,
            setup_id: self.setup.id(),
            blocks,
        }
    }

    /// A call made now: the served blocks it is answered with ([`Table::snapshot`]), and what the table's backend
    /// says of it when it is made ([`AnswerBackend::ask`]): whether a device should answer it, and what the device keeps
    /// for it until it is answered. The call is answered with [`Table::respond_at`] on its snapshot, and the
    /// [`AskedCall`] dropped after. It does not block: it can be made on the JavaScript thread.
    pub fn ask(&self, requests: usize) -> AskedCall {
        let snapshot = self.snapshot();
        let (backend, again) = {
            let placed = self.read_placed();
            (
                placed.backend.clone(),
                placed.again && placed.home.is_some(),
            )
        };
        if again {
            // The call places the table on its device again: a thread that waits on the device answers it.
            return AskedCall {
                snapshot,
                ask: Ask {
                    on_device: true,
                    hold: None,
                },
            };
        }
        // A backend that panics when asked has the call answered on the CPU's pool, which it then decides alone.
        let ask = catch_unwind(AssertUnwindSafe(|| {
            backend.ask(self.number, &snapshot.blocks, requests)
        }))
        .unwrap_or_default();
        AskedCall { snapshot, ask }
    }

    /// The table's generation now: 1 after the build, raised by every change of what answers see.
    pub fn generation(&self) -> u64 {
        self.read_state().generation
    }

    /// The served blocks now, as a backend sees them ([`Table::snapshot`]).
    pub fn view(&self) -> TableView<'_> {
        let snapshot = self.snapshot();
        TableView {
            table: self,
            generation: snapshot.generation,
            blocks: snapshot.blocks,
        }
    }

    /// What the table keeps of its blocks' hints, and what its compiles did with them ([`crate::hints`]).
    pub fn hints_info(&self) -> HintsInfo {
        self.context.kept.info()
    }

    /// Keeps one block's hints for its next compile, or not. Turned off, the kept hints are dropped and every block
    /// is compiled from its cells alone, as a table without them always was; the answers and masks are the same
    /// either way. On by default, unless [`crate::HINTS_ENV`] says `off`.
    pub fn keep_hints(&self, on: bool) {
        self.context.kept.set(on);
    }

    /// A copy of the hints kept for block `index`. For tests.
    #[doc(hidden)]
    pub fn kept_hints(&self, index: usize) -> Option<Vec<Vec<u64>>> {
        self.context.kept.kept_columns(index)
    }

    /// The hints of one block's cells (`rows × RING`, column-major), every column computed from the cells. For
    /// tests.
    #[doc(hidden)]
    pub fn whole_hints(&self, cells: &[u16]) -> Result<Vec<Vec<u64>>, Error> {
        let (rows, d) = (self.rows(), RING);
        if cells.len() != rows * d {
            return Err(Error::invalid("one column block of cells"));
        }
        (0..d)
            .into_par_iter()
            .map(|col| {
                let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                    .chunks_exact(d)
                    .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
                    .collect();
                self.context.lift.public_dot(&self.context.polys, &coeffs)
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)
    }

    /// Writes `cells` along row `row` from column `col` (cell i at column `col + i`), in place, into whichever blocks
    /// they reach. Answers do not see them until each block is compiled again ([`Table::compile_block`]). Returns the
    /// blocks written. A block whose compiled state answers still use is copied before its first write after a compile.
    pub fn write(&self, row: usize, col: usize, cells: &[u16]) -> Result<Vec<usize>, Error> {
        let (rows, cols) = (self.rows(), self.capacity * RING);
        if cells.is_empty() {
            return Err(Error::invalid("a write holds at least one cell"));
        }
        if row >= rows {
            return Err(Error::invalid(format!(
                "row {row} is outside a table of {rows} rows"
            )));
        }
        if col >= cols || cells.len() > cols - col {
            return Err(Error::invalid(format!(
                "{} cells from column {col} do not fit a table allocated for {cols} columns",
                cells.len()
            )));
        }
        check_plaintexts(&self.setup, cells.iter().copied())?;
        let (first, last) = (col / RING, (col + cells.len() - 1) / RING);
        let mut state = self.write_state();
        for block in first..=last {
            let slot = &mut state.slots[block];
            slot.version += 1;
            let target = Arc::make_mut(&mut slot.cells);
            let (start, end) = (
                col.max(block * RING),
                (col + cells.len()).min((block + 1) * RING),
            );
            for c in start..end {
                target[(c - block * RING) * rows + row] = cells[c - col];
            }
        }
        Ok((first..=last).collect())
    }

    /// Compiles block `index` from its cells as written: again, when it is served, or for the first time when it is
    /// the first block past the served ones (records reached it), which serves it. The block is compiled outside the
    /// lock, so answers go on meanwhile with the block's old state, and put in place under it. The compiled block it
    /// replaces is handed back. When two compiles of one block overlap, or a prepared block of it is served while it
    /// runs, the later cells stay.
    ///
    /// It is [`Table::begin_compile`], [`Table::compile_aside`] and [`Table::put_compiled`] one after another, which a
    /// caller that compiles on another thread calls apart.
    pub fn compile_block(&self, index: usize) -> Result<CompiledBlock, Error> {
        self.compile_block_with(index, None)
    }

    /// [`Table::compile_block`], noting in `witness` the threads that compiled the block's hints. For tests only.
    #[doc(hidden)]
    pub fn compile_block_witnessed(
        &self,
        index: usize,
        witness: &Witness,
    ) -> Result<CompiledBlock, Error> {
        self.compile_block_with(index, Some(witness))
    }

    fn compile_block_with(
        &self,
        index: usize,
        witness: Option<&Witness>,
    ) -> Result<CompiledBlock, Error> {
        let job = self.begin_compile(index)?;
        let aside = self.compile_aside_with(job, witness)?;
        self.put_compiled(aside)
    }

    /// Queues work of this table's blocks (the compile of a [`CompileJob`], the finish of a [`PrepareJob`]) to run on
    /// rayon's pool after the block work queued before it: a table's block work runs one piece after another, so a
    /// worker of the pool waiting inside an answer finds at most one of the table's compiles to take up. Another
    /// table's block work runs beside it.
    ///
    /// When the table's backend compiles its blocks on its device ([`AnswerBackend::compiles`]), the piece runs on a
    /// thread of its own instead (`ipir-sp-<backend>-compile`, at the process's priority), still after the work queued
    /// before it: a compile that waits for the device never holds a worker of the pool.
    pub fn queue_block_work(&self, work: impl FnOnce() + Send + 'static) {
        let backend = self.current_backend();
        let compiles =
            catch_unwind(AssertUnwindSafe(|| backend.compiles(self.number))).unwrap_or(false);
        if compiles {
            self.lane
                .queue_apart(format!("ipir-sp-{}-compile", backend.name()), work);
        } else {
            self.lane.queue(work);
        }
    }

    /// Block work of this table queued behind the piece running ([`Table::queue_block_work`]).
    pub fn block_work_queued(&self) -> usize {
        self.lane.queued()
    }

    /// Takes block `index`'s cells as written now, for a compile: again, when it is served, or for the first time
    /// when it is the first block past the served ones. Cells written after this call do not reach the compile.
    pub fn begin_compile(&self, index: usize) -> Result<CompileJob, Error> {
        let state = self.read_state();
        if index >= self.capacity {
            return Err(Error::invalid(format!(
                "block {index} is outside a table allocated for {} column blocks",
                self.capacity
            )));
        }
        if index > state.served {
            return Err(Error::invalid(format!(
                "block {index} cannot be compiled before block {}: a table serves its first blocks",
                state.served
            )));
        }
        if index == state.served && !self.growable {
            return Err(Error::invalid(
                "a table on a setup that hashes its column count cannot gain a block",
            ));
        }
        let slot = &state.slots[index];
        Ok(CompileJob {
            table: self.number,
            index,
            cells: slot.cells.clone(),
            version: slot.version,
        })
    }

    /// Compiles the cells a [`CompileJob`] took, on the calling thread and the current rayon pool, without the table's
    /// lock: answers and writes go on meanwhile. Nothing of the table changes. When the table's backend compiles on its
    /// device ([`AnswerBackend::compile`]) and the calling thread is no rayon worker, the device compiles the block,
    /// whose copy it then holds for the step that serves it; a device that fails or has no room leaves the block to the
    /// CPU, and [`CompiledBlock::warnings`] says why once it is put in place.
    pub fn compile_aside(&self, job: CompileJob) -> Result<CompiledAside, Error> {
        self.compile_aside_with(job, None)
    }

    /// [`Table::compile_aside`], noting in `witness` the threads that compiled the block's hints. For tests only.
    #[doc(hidden)]
    pub fn compile_aside_witnessed(
        &self,
        job: CompileJob,
        witness: &Witness,
    ) -> Result<CompiledAside, Error> {
        self.compile_aside_with(job, Some(witness))
    }

    fn compile_aside_with(
        &self,
        job: CompileJob,
        witness: Option<&Witness>,
    ) -> Result<CompiledAside, Error> {
        if job.table != self.number {
            return Err(Error::invalid("this compile is another table's"));
        }
        let (block, warnings) = self.compile_here(job.index, job.cells, witness)?;
        Ok(CompiledAside {
            table: self.number,
            version: job.version,
            block,
            warnings,
        })
    }

    /// Compiles block `index` from `cells`: on the device of the table's backend when it compiles there
    /// ([`AnswerBackend::compile`]) and the calling thread is no worker of a rayon pool, else by the CPU's compile on
    /// the current rayon pool. Gives the block, and what the caller should know: why the device did not compile a
    /// block it was asked to (the CPU compiled it). No lock of the table is held while the block is compiled.
    fn compile_here(
        &self,
        index: usize,
        cells: Arc<Vec<u16>>,
        witness: Option<&Witness>,
    ) -> Result<(Arc<ServedBlock>, Vec<String>), Error> {
        let mut warnings = Vec::new();
        // A compile on a device waits for the device: never on a worker of a rayon pool, whose other work it would hold.
        if rayon::current_thread_index().is_none() {
            let backend = self.current_backend();
            let asked = catch_unwind(AssertUnwindSafe(|| {
                backend.compile(self.number, &self.setup, index, &cells)
            }))
            .unwrap_or_else(|_| Some(Err(AnswerFailure("it panicked".to_string()))));
            match asked {
                None => {}
                Some(Ok(block))
                    if block.index == index
                        && block.rows == self.rows()
                        && Arc::ptr_eq(&block.cells, &cells) =>
                {
                    return Ok((block, warnings));
                }
                Some(Ok(_)) => warnings.push(format!(
                    "block {index} was compiled on the CPU: the {} backend gave another block for it",
                    backend.name()
                )),
                Some(Err(failure)) => warnings.push(format!(
                    "block {index} was compiled on the CPU: the {} backend did not compile it on its device ({failure})",
                    backend.name()
                )),
            }
        }
        let block = compile_cells(
            &self.setup,
            &self.context,
            index,
            cells,
            witness,
            KeptHints::Followed,
        )?;
        Ok((Arc::new(block), warnings))
    }

    /// Puts a block compiled by [`Table::compile_aside`] in place, under the table's lock, unless later cells of its
    /// block were served meanwhile (another compile, or a prepared block): those stay, and this one is dropped
    /// ([`CompiledBlock::dropped`]). A block put in place raises the table's generation; the first block past the
    /// served ones is served by it.
    pub fn put_compiled(&self, aside: CompiledAside) -> Result<CompiledBlock, Error> {
        if aside.table != self.number {
            return Err(Error::invalid("this compiled block is another table's"));
        }
        let CompiledAside {
            version,
            block,
            warnings: compiled,
            ..
        } = aside;
        let index = block.index;
        let mut state = self.write_state();
        let served = state.served;
        let generation = state.generation;
        let slot = &mut state.slots[index];
        if let Some(current) = slot
            .served
            .as_ref()
            .filter(|_| slot.served_version > version)
        {
            return Ok(CompiledBlock {
                index,
                masks: current.masks.clone(),
                served,
                generation,
                dropped: true,
                timing: block.timing,
                previous: None,
                warnings: compiled,
            });
        }
        let previous = slot.served.replace(block.clone());
        slot.served_version = version;
        self.context
            .kept
            .served(index, &block.cells, block.take_hints());
        state.generation += 1;
        let mut changes = vec![TableChange::BlockCompiled { block: &block }];
        if index == served {
            state.served += 1;
            changes.push(TableChange::Served {
                blocks: state.served,
            });
        }
        let mut warnings = compiled;
        warnings.extend(self.notify(&changes));
        Ok(CompiledBlock {
            index,
            masks: block.masks.clone(),
            served: state.served,
            generation: state.generation,
            dropped: false,
            timing: block.timing,
            previous,
            warnings,
        })
    }

    /// Compiles block `index` aside, without serving it: from `cells` (the block's `rows × RING` cells,
    /// column-major) when given, else from its cells as written, with `runs` written over them (each inside the
    /// block). Answers do not see the block until [`Table::serve`]; the table's own cells do not change until then
    /// either.
    ///
    /// It is [`Table::begin_prepare`] then [`Table::finish_prepare`], which a caller that compiles on another thread
    /// calls apart.
    pub fn prepare_block(
        &self,
        index: usize,
        cells: Option<&[u16]>,
        runs: &[Run<'_>],
    ) -> Result<PreparedBlock, Error> {
        let job = self.begin_prepare(index, cells, runs)?;
        self.finish_prepare(job)
    }

    /// Takes what a prepared block of block `index` is made from, now: `cells` and `runs`, copied (on the calling
    /// thread), and, without `cells`, the block's cells as written now. Neither a write after this call nor a later
    /// change of the slices given reaches the prepared block. A table keeps at most its capacity of prepared blocks
    /// and preparations begun; one more is refused until one is served or discarded.
    pub fn begin_prepare(
        &self,
        index: usize,
        cells: Option<&[u16]>,
        runs: &[Run<'_>],
    ) -> Result<PrepareJob, Error> {
        let rows = self.rows();
        if index >= self.capacity {
            return Err(Error::invalid(format!(
                "block {index} is outside a table allocated for {} column blocks",
                self.capacity
            )));
        }
        if let Some(cells) = cells {
            if cells.len() != rows * RING {
                return Err(Error::invalid(format!(
                    "a column block of a {rows}-row table is {} cells, got {}",
                    rows * RING,
                    cells.len()
                )));
            }
            check_plaintexts(&self.setup, cells.iter().copied())?;
        }
        let (start, end) = (index * RING, (index + 1) * RING);
        for run in runs {
            if run.cells.is_empty()
                || run.row >= rows
                || run.col < start
                || run.col + run.cells.len() > end
            {
                return Err(Error::invalid(format!(
                    "a run of {} cells at row {} from column {} is not inside block {index} (columns {start} to {})",
                    run.cells.len(),
                    run.row,
                    run.col,
                    end - 1
                )));
            }
            check_plaintexts(&self.setup, run.cells.iter().copied())?;
        }
        let (base, version, reservation) = {
            let state = self.write_state();
            let held = state.prepared.len() + self.preparing.load(Ordering::SeqCst);
            if held >= self.capacity {
                return Err(Error::invalid(format!(
                    "the table holds {held} prepared blocks and preparations, the most it keeps (its capacity, {}): \
                     serve or discard one first",
                    self.capacity
                )));
            }
            self.preparing.fetch_add(1, Ordering::SeqCst);
            let slot = &state.slots[index];
            (
                slot.cells.clone(),
                slot.version,
                Reservation(self.preparing.clone()),
            )
        };
        Ok(PrepareJob {
            table: self.number,
            index,
            base: cells.is_none().then_some(base),
            cells: cells.map(<[u16]>::to_vec),
            runs: runs
                .iter()
                .map(|run| (run.row, run.col - start, run.cells.to_vec()))
                .collect(),
            version,
            _reservation: reservation,
        })
    }

    /// Makes the prepared block a [`PrepareJob`] took, on the calling thread and the current rayon pool, and keeps it
    /// aside under the table's lock until [`Table::serve`] or [`Table::discard`]. It is compiled on the device of the
    /// table's backend as [`Table::compile_aside`] says; why a device did not compile it is said in
    /// [`ServedSet::warnings`] when it is served.
    pub fn finish_prepare(&self, job: PrepareJob) -> Result<PreparedBlock, Error> {
        if job.table != self.number {
            return Err(Error::invalid("this preparation is another table's"));
        }
        let rows = self.rows();
        let PrepareJob {
            index,
            base,
            cells,
            runs,
            version,
            _reservation,
            ..
        } = job;
        let mut new = match (cells, base) {
            (Some(cells), _) => cells,
            (None, Some(base)) => base.as_ref().clone(),
            (None, None) => unreachable!("a preparation takes cells or the block's cells"),
        };
        // What each run replaces, read before any run is written: overlapping runs both name the cells as they were.
        let replaced: Vec<Vec<u16>> = runs
            .iter()
            .map(|(row, col, cells)| {
                (0..cells.len())
                    .map(|i| new[(col + i) * rows + row])
                    .collect()
            })
            .collect();
        for (row, col, cells) in &runs {
            for (i, &value) in cells.iter().enumerate() {
                new[(col + i) * rows + row] = value;
            }
        }
        let (block, warnings) = self.compile_here(index, Arc::new(new), None)?;
        let mut state = self.write_state();
        let id = NEXT_PREPARED.fetch_add(1, Ordering::Relaxed);
        let prepared = PreparedBlock {
            id,
            table: self.number,
            index,
            masks: block.masks.clone(),
            timing: block.timing,
            replaced,
        };
        state.prepared.insert(
            id,
            Prepared {
                base: version,
                block,
                warnings,
            },
        );
        // Kept: it counts against the cap as a prepared block now, not as a preparation.
        drop(_reservation);
        Ok(prepared)
    }

    /// Serves the prepared blocks `ids` together, in one step under the table's lock: an answer sees all of them or
    /// none. Each block's cells become the table's, and the compiled block it replaces is handed back; the other
    /// prepared blocks of those blocks, which could no longer be served, are dropped. All are checked before any is
    /// served, so a refusal serves none and keeps them all prepared: a number this table has not (another table's,
    /// or one served, discarded or dropped), two of one block, a block whose cells changed since it was prepared (a
    /// write, or another prepared block served), a block past the served ones that does not continue them.
    pub fn serve(&self, ids: &[u64]) -> Result<ServedSet, Error> {
        let mut state = self.write_state();
        if ids.is_empty() {
            return Err(Error::invalid("serve takes at least one prepared block"));
        }
        let mut chosen: Vec<(usize, u64)> = Vec::with_capacity(ids.len());
        for &id in ids {
            let prepared = state.prepared.get(&id).ok_or_else(|| {
                Error::invalid(format!(
                    "this table has no prepared block {id}: it is another table's, or it was served, discarded or \
                     dropped"
                ))
            })?;
            let index = prepared.block.index;
            if chosen.iter().any(|&(other, _)| other == index) {
                return Err(Error::invalid(format!(
                    "two prepared blocks of block {index} in one serve"
                )));
            }
            if state.slots[index].version != prepared.base {
                return Err(Error::invalid(format!(
                    "block {index}'s cells changed since prepared block {id} was made from them: prepare it again"
                )));
            }
            chosen.push((index, id));
        }
        chosen.sort_unstable();
        let mut served = state.served;
        for &(index, _) in &chosen {
            if index == served {
                served += 1;
            } else if index > served {
                return Err(Error::invalid(format!(
                    "block {index} cannot be served before block {served}: a table serves its first blocks"
                )));
            }
        }
        if served > state.served && !self.growable {
            return Err(Error::invalid(
                "a table on a setup that hashes its column count cannot gain a block",
            ));
        }
        // The whole set is put in place, then the backend is told of it in one call.
        let mut previous = Vec::new();
        let mut blocks = Vec::with_capacity(chosen.len());
        // Why a device did not compile a block of the set, said now that it is served.
        let mut warnings = Vec::new();
        for &(index, id) in &chosen {
            let prepared = state.prepared.remove(&id).expect("checked above");
            warnings.extend(prepared.warnings);
            let slot = &mut state.slots[index];
            slot.cells = prepared.block.cells.clone();
            slot.version += 1;
            slot.served_version = slot.version;
            previous.extend(slot.served.replace(prepared.block.clone()));
            self.context
                .kept
                .served(index, &prepared.block.cells, prepared.block.take_hints());
            blocks.push(prepared.block);
        }
        // The other prepared blocks of the blocks served were made from cells those blocks no longer have.
        let indexes: Vec<usize> = chosen.iter().map(|&(index, _)| index).collect();
        let dropped: Vec<u64> = state
            .prepared
            .iter()
            .filter(|(_, prepared)| indexes.contains(&prepared.block.index))
            .map(|(&id, _)| id)
            .collect();
        for id in &dropped {
            state.prepared.remove(id);
        }
        let mut changes: Vec<TableChange<'_>> = blocks
            .iter()
            .map(|block| TableChange::BlockCompiled { block })
            .collect();
        if served > state.served {
            state.served = served;
            changes.push(TableChange::Served { blocks: served });
        }
        state.generation += 1;
        warnings.extend(self.notify(&changes));
        Ok(ServedSet {
            served,
            generation: state.generation,
            indexes,
            previous,
            dropped,
            warnings,
        })
    }

    /// Drops a prepared block. False if this table has none of that number (another table's is left alone).
    pub fn discard(&self, id: u64) -> bool {
        self.write_state().prepared.remove(&id).is_some()
    }

    /// A served block's published masks ([`crate::BLOCK_MASKS_BYTES`], no header). [`Table::snapshot`] gives them with
    /// their generation.
    pub fn block_masks(&self, index: usize) -> Result<Vec<u8>, Error> {
        self.snapshot().block_masks(index)
    }

    /// The table's published masks file for its served blocks ([`Snapshot::published_masks`]). [`Table::snapshot`]
    /// gives it with its generation.
    pub fn published_masks(&self) -> Vec<u8> {
        self.snapshot().published_masks()
    }

    /// Answers a call: 1 to [`crate::CALL_REQUESTS`] requests laid end to end, each one of this table's length. Every
    /// request is checked first, so a request the scheme refuses refuses the whole call and nothing is answered
    /// ([`crate::ErrorKind::Refused`]).
    /// The answers are laid end to end in the requests' order, each the bytes upstream's `NativeServer::respond`
    /// gives for the served blocks, whatever backend answers. When a backend other than the CPU fails, the CPU answers
    /// the call, a warning says so, and the table is answered by the CPU from then on.
    pub fn respond(&self, call: &[u8]) -> Result<Answers, Error> {
        let asked = self.ask(call.len() / request::request_len(&self.setup).max(1));
        self.respond_at(asked.snapshot(), call)
    }

    /// As [`Table::respond`], with the served blocks of `snapshot`, taken when the call arrived: blocks compiled or
    /// served since do not reach it.
    pub fn respond_at(&self, snapshot: &Snapshot, call: &[u8]) -> Result<Answers, Error> {
        if snapshot.table != self.number {
            return Err(Error::invalid("this snapshot is another table's"));
        }
        let requests = request::check_call(&self.setup, call)?;
        let view = TableView {
            table: self,
            generation: snapshot.generation,
            blocks: snapshot.blocks.clone(),
        };
        let cols = view.cols();
        let body_len = packed_len(cols, self.setup.profile().response_bits());
        // A step since the table's device failed: the table is placed on the device again first.
        let mut placement: Vec<String> = self.place_again().into_iter().collect();
        let (backend, failed) = {
            let placed = self.read_placed();
            (placed.backend.clone(), placed.failed.clone())
        };
        let name = backend.name().to_string();
        // A table whose backend failed is answered by the CPU, and every answer says so.
        let mut warnings: Vec<String> = failed.into_iter().collect();
        let attempt = catch_unwind(AssertUnwindSafe(|| {
            backend.answer_encoded(&view, &requests)
        }))
        .unwrap_or_else(|_| Err(crate::AnswerFailure("it panicked".to_string())))
        .and_then(|encoded| {
            if encoded.bodies.len() == requests.len() * body_len {
                Ok(encoded)
            } else {
                Err(crate::AnswerFailure(format!(
                    "it gave {} bytes of answers for {} answers of {body_len} bytes",
                    encoded.bodies.len(),
                    requests.len()
                )))
            }
        });
        let (encoded, by) = match attempt {
            Ok(mut encoded) => {
                let by = encoded.by.take().unwrap_or(name);
                warnings.append(&mut encoded.warnings);
                if by != CPU && self.read_placed().tries > 0 {
                    // The device answered: the count of tries in a row starts again.
                    self.write_placed().tries = 0;
                }
                (encoded, by)
            }
            Err(failure) => {
                if name == CPU {
                    return Err(Error::failed(format!("the CPU's answer failed: {failure}")));
                }
                warnings.push(format!(
                    "the {name} backend failed to answer a call of {} requests ({failure}); the CPU answered it",
                    requests.len()
                ));
                placement.extend(self.fall_back(
                    &backend,
                    format!("the {name} backend failed to answer a call ({failure}); the CPU answers this table since"),
                    format!("the {name} backend failed to answer a call ({failure}); the CPU answered the call"),
                ));
                let encoded = CpuBackend
                    .answer_encoded(&view, &requests)
                    .map_err(|failure| {
                        Error::failed(format!("the CPU's answer failed: {failure}"))
                    })?;
                (encoded, CPU.to_string())
            }
        };
        if encoded.bodies.len() != requests.len() * body_len {
            return Err(Error::failed(format!(
                "the {by} backend gave answers of the wrong shape"
            )));
        }
        Ok(Answers {
            bytes: self.lay(&requests, &encoded.bodies),
            count: requests.len(),
            generation: snapshot.generation,
            backend: by,
            warnings,
            device_ms: encoded.device_ms,
            placement: (!placement.is_empty()).then(|| placement.join("; ")),
        })
    }

    /// The answers to `requests` laid end to end: each one's header, then its body out of `bodies`, all of one length.
    fn lay(&self, requests: &[CheckedRequest], bodies: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(requests.len() * (36 + 32) + bodies.len());
        for (request, body) in requests
            .iter()
            .zip(bodies.chunks_exact(bodies.len() / requests.len()))
        {
            bytes.extend(ANSWER_MAGIC);
            bytes.extend(self.setup.id());
            bytes.extend(request.digest());
            bytes.extend(body);
        }
        bytes
    }

    /// Whether the CPU answers this table's calls now, with no step pending that places it on a device again.
    pub(crate) fn cpu_answers(&self) -> bool {
        let placed = self.read_placed();
        placed.backend.name() == CPU && !(placed.again && placed.home.is_some())
    }

    /// Answers several calls made against the same served blocks (`snapshot`), each as [`Table::respond_at`] answers
    /// it alone: the same bytes, generation, backend and warnings, and a call the scheme refuses is refused alone.
    /// When the CPU answers the table, all the calls' requests go through one pass over it ([`crate::cpu`]), so the
    /// table is read from memory once for all of them; the calls may hold more than [`crate::CALL_REQUESTS`] requests
    /// together. Otherwise, and for fewer than two calls to answer, each call is answered alone, one after another.
    pub fn respond_together(
        &self,
        snapshot: &Snapshot,
        calls: &[&[u8]],
    ) -> Vec<Result<Answers, Error>> {
        let alone = || -> Vec<Result<Answers, Error>> {
            calls
                .iter()
                .map(|call| self.respond_at(snapshot, call))
                .collect()
        };
        if calls.len() < 2 || snapshot.table != self.number || !self.cpu_answers() {
            return alone();
        }
        let mut checked: Vec<Result<Vec<CheckedRequest>, Error>> = calls
            .par_iter()
            .map(|call| request::check_call(&self.setup, call))
            .collect();
        if checked.iter().filter(|call| call.is_ok()).count() < 2 {
            return alone();
        }
        let view = TableView {
            table: self,
            generation: snapshot.generation,
            blocks: snapshot.blocks.clone(),
        };
        let body_len = packed_len(view.cols(), self.setup.profile().response_bits());
        // A table whose backend failed is answered by the CPU, and every answer says so.
        let warnings: Vec<String> = self.read_placed().failed.clone().into_iter().collect();
        let mut counts = Vec::with_capacity(calls.len());
        let mut requests = Vec::new();
        for call in &mut checked {
            if let Ok(call) = call {
                counts.push(call.len());
                requests.append(call);
            } else {
                counts.push(0);
            }
        }
        let bodies = catch_unwind(AssertUnwindSafe(|| {
            CpuBackend.answer_encoded(&view, &requests)
        }))
        .unwrap_or_else(|_| Err(crate::AnswerFailure("it panicked".to_string())))
        .and_then(|encoded| {
            if encoded.bodies.len() == requests.len() * body_len {
                Ok(encoded.bodies)
            } else {
                Err(crate::AnswerFailure(
                    "it gave answers of the wrong shape".to_string(),
                ))
            }
        })
        .map_err(|failure| Error::failed(format!("the CPU's answer failed: {failure}")));
        let mut first = 0;
        checked
            .into_iter()
            .zip(counts)
            .map(|(call, count)| {
                call?;
                let bodies = bodies.as_ref().map_err(Clone::clone)?;
                let bytes = self.lay(
                    &requests[first..first + count],
                    &bodies[first * body_len..(first + count) * body_len],
                );
                first += count;
                Ok(Answers {
                    bytes,
                    count,
                    generation: snapshot.generation,
                    backend: CPU.to_string(),
                    warnings: warnings.clone(),
                    device_ms: None,
                    placement: None,
                })
            })
            .collect()
    }

    /// Keeps a compiled block this table served and a serve or a compile replaced ([`ServedSet::previous`],
    /// [`CompiledBlock::previous`]), for the answers at the heights it served ([`Table::take_past`]): its masks and its
    /// compiled state. Its cells are let go with `block`, once no answer uses them.
    pub fn keep_past(&self, block: Arc<ServedBlock>) -> Result<PastBlock, Error> {
        if block.rows != self.rows() || block.index >= self.capacity {
            return Err(Error::invalid(
                "this compiled block is not one of this table's: another row count, or past its capacity",
            ));
        }
        Ok(PastBlock::new(self.number, &block))
    }

    /// Takes what an answer at an earlier height answers with, now: the served blocks of `snapshot` (taken when the call
    /// arrived), of which the first `blocks` were served then; `past`, for each of them that changed since, the block it
    /// was served as then, with its state if it is in memory; and `changes`, every cell written since, each once, with its
    /// value then (cells of blocks not answered are not read). Nothing is checked yet ([`Table::start_past`]).
    pub fn take_past(
        &self,
        snapshot: Snapshot,
        blocks: usize,
        past: &[Arc<PastBlock>],
        changes: Vec<CellBefore>,
    ) -> PastCall {
        PastCall::new(snapshot, blocks, past, changes)
    }

    /// Checks `past` and `call`, then starts to make the states `past` misses, or joins the calls that make them.
    ///
    /// Refused as `Invalid`: blocks taken from another table; no block or more than the snapshot serves; a past block of
    /// another table or not answered, or two of one index; a cell outside the table or named twice; and a cell of an
    /// answered block given no past block whose value then is not its value now, since that block's state now would pack
    /// it into an answer that decodes to other cells, with nothing to show it. Then `call` is refused as
    /// [`Table::respond`] refuses it.
    ///
    /// A state let go ([`PastBlock::let_go`]) is made from the block's cells of the snapshot with the cells written since
    /// taken back, compiled on the CPU on one thread at the build pool's lower priority, and used only if its masks are
    /// those the block was served with. It starts from the hints the table keeps, and changes neither those hints nor the
    /// table's prepared blocks. It stays in its [`PastBlock`] once made. The states a call starts are made one after
    /// another. Refused as `PastBusy`, with nothing started, when one must be started and [`crate::past_places`] calls
    /// make states already.
    pub fn start_past(&self, call: &[u8], past: PastCall) -> Result<PastStarted, Error> {
        self.check_past(&past)?;
        let requests = request::check_call(&self.setup, call)?;
        let (setup, context) = (self.setup.clone(), self.context.clone());
        let make = Box::new(
            move |snapshot: &Snapshot, index: usize, changes: &[CellBefore]| {
                let now = &snapshot.blocks[index];
                let mut cells = now.cells.as_ref().clone();
                for change in changes {
                    if change.col as usize / RING == index {
                        cells[(change.col as usize % RING) * now.rows + change.row as usize] =
                            change.before;
                    }
                }
                let cells = Arc::new(cells);
                compile_cells(&setup, &context, index, cells, None, KeptHints::Read)
            },
        );
        past.start(make, requests)
    }

    fn own(&self, snapshot: &Snapshot) -> Result<(), Error> {
        if snapshot.table != self.number {
            return Err(Error::invalid("this snapshot is another table's"));
        }
        Ok(())
    }

    /// The `Invalid` refusals of [`Table::start_past`].
    fn check_past(&self, past: &PastCall) -> Result<(), Error> {
        let (snapshot, blocks, changes) = (&past.snapshot, past.blocks, &past.changes);
        self.own(snapshot)?;
        let served = snapshot.blocks.len();
        if blocks == 0 || blocks > served {
            return Err(Error::invalid(format!(
                "an answer at an earlier height answers 1 to {served} column blocks (those served then), got {blocks}"
            )));
        }
        let rows = self.rows();
        let mut given = HashSet::new();
        for block in past.replaced() {
            if block.table() != self.number || block.rows() != rows {
                return Err(Error::invalid(format!(
                    "the replaced block {} given is another table's",
                    block.index()
                )));
            }
            if block.index() >= blocks {
                return Err(Error::invalid(format!(
                    "a state is given for block {}, which is not answered (blocks 0 to {})",
                    block.index(),
                    blocks - 1
                )));
            }
            if !given.insert(block.index()) {
                return Err(Error::invalid(format!(
                    "two states are given for block {}",
                    block.index()
                )));
            }
        }
        let cols = self.capacity * RING;
        let mut named = HashSet::with_capacity(changes.len());
        for change in changes {
            if change.row as usize >= rows || change.col as usize >= cols {
                return Err(Error::invalid(format!(
                    "a cell to take back at row {}, column {} is outside a table of {rows} rows allocated for {cols} \
                     columns",
                    change.row, change.col
                )));
            }
            if !named.insert((change.row, change.col)) {
                return Err(Error::invalid(format!(
                    "the cell at row {}, column {} is named twice: each cell once, with its value at the height \
                     answered for",
                    change.row, change.col
                )));
            }
        }
        check_plaintexts(&self.setup, changes.iter().map(|change| change.before))?;
        for change in changes.iter().filter(|c| (c.col as usize) < blocks * RING) {
            let block = change.col as usize / RING;
            if !given.contains(&block) && cell_of(&snapshot.blocks[block], change) != change.before
            {
                return Err(Error::invalid(format!(
                    "column block {block} changed since the height answered for (the cell at row {}, column {}): \
                     pack it with the state it was served with then",
                    change.row, change.col
                )));
            }
        }
        Ok(())
    }

    /// Answers a call as the table was at an earlier height, with what [`Table::take_past`] took: [`Table::start_past`],
    /// then [`Table::answer_past`], which waits on this thread for the states being made.
    pub fn respond_past(&self, call: &[u8], past: PastCall) -> Result<Answers, Error> {
        self.answer_past(call, self.start_past(call, past)?)
    }

    /// Answers `call`, which [`Table::start_past`] accepted: the first pass over the current cells of the blocks served then, the
    /// cells written since taken back to their values then (one multiply-add a cell and request, as patch 0004's
    /// `take_back`), and each answered block packed with its state then or, for a block that did not change, its state now.
    /// Every request of the call goes through one pass, as at the latest height ([`crate::cpu`]). The answers are those a
    /// table built whole at that height gives the same requests, laid end to end; their generation is the snapshot's.
    ///
    /// A state being made is waited for ([`PastStarted::when_made`] waits without a thread); one that could not be made
    /// fails the call (`Failed`). Runs on the CPU, on the current rayon pool, whatever backend answers the table's calls:
    /// it reads the cells and compiled states kept on the host, and leaves the table's placement as it is. The answers name
    /// the CPU, with no device time and no change of placement.
    pub fn answer_past(&self, call: &[u8], mut past: PastStarted) -> Result<Answers, Error> {
        let requests = match past.requests.take() {
            Some(requests) => requests,
            None => request::check_call(&self.setup, call)?,
        };
        let snapshot = &past.snapshot;
        self.own(snapshot)?;
        let rows = self.rows();
        let answered = past.blocks * RING;
        let chosen = past.hold()?;
        let blocks: Vec<cpu::Block<'_>> = chosen
            .iter()
            .zip(&snapshot.blocks)
            .map(|(given, now)| cpu::Block {
                cells: now.cells(),
                state: given.as_deref().unwrap_or_else(|| now.preprocessed()),
            })
            .collect();
        let mut changes = past.changes;
        changes.retain(|change| (change.col as usize) < answered);
        let q = self.setup.profile().packing().q();
        let coefficients =
            cpu::answer_blocks(q, rows, &blocks, &changes, &requests, cpu::Packing::Auto)
                .ok_or_else(|| failed("the table's modulus is not a power of two"))?
                .map_err(failed)?;
        let bodies = encode_coefficients(&self.setup, answered, requests.len(), &coefficients)
            .map_err(failed)?;
        let bytes = self.lay(&requests, &bodies);
        Ok(Answers {
            bytes,
            count: requests.len(),
            generation: snapshot.generation,
            backend: CPU.to_string(),
            warnings: Vec::new(),
            device_ms: None,
            placement: None,
        })
    }

    /// Checks a call as [`Table::respond`] does, without answering it.
    pub fn check_call(&self, call: &[u8]) -> Result<Vec<CheckedRequest>, Error> {
        request::check_call(&self.setup, call)
    }

    /// The count of requests in a call of `len` bytes, without reading it: whole requests of this table's length, at
    /// least one and at most [`crate::CALL_REQUESTS`]; refused otherwise, as [`Table::respond`] refuses it.
    pub fn call_requests(&self, len: usize) -> Result<usize, Error> {
        request::call_count(&self.setup, len)
    }

    pub fn info(&self) -> TableInfo {
        let state = self.read_state();
        let (backend, backend_reason, device_bytes) = {
            let placed = self.read_placed();
            (
                placed.backend.name().to_string(),
                placed.reason.clone(),
                placed.backend.device_bytes(self.number),
            )
        };
        let pending = state
            .slots
            .iter()
            .enumerate()
            .filter(|(index, slot)| match &slot.served {
                Some(block) if *index < state.served => !Arc::ptr_eq(&slot.cells, &block.cells),
                _ => slot.version > 0,
            })
            .map(|(index, _)| index)
            .collect();
        TableInfo {
            number: self.number,
            rows: self.rows(),
            capacity: self.capacity,
            served: state.served,
            generation: state.generation,
            setup_id: self.setup.id(),
            backend,
            backend_reason,
            device_bytes,
            growable: self.growable,
            cells_bytes: self.capacity * RING * self.rows() * 2,
            packing_bytes: state.slots[..state.served]
                .iter()
                .filter_map(|slot| slot.served.as_ref())
                .map(|block| block.pre.coefficient_bytes())
                .sum(),
            pending,
            prepared: state
                .prepared
                .iter()
                .map(|(&id, prepared)| (id, prepared.block.index))
                .collect(),
            pool: self.built_on,
        }
    }

    fn read_placed(&self) -> RwLockReadGuard<'_, Placed> {
        self.placed
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write_placed(&self) -> RwLockWriteGuard<'_, Placed> {
        self.placed
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn read_state(&self) -> RwLockReadGuard<'_, State> {
        self.state
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write_state(&self) -> RwLockWriteGuard<'_, State> {
        self.state
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Table {
    /// Tells the table's backend of one step's changes, in one call; the caller holds the table's write lock. A panic
    /// in it moves the table to the CPU for good ([`Table::fall_back_held`]), whose answers each carry a warning from
    /// then on, and gives the warning to pass on with the step's result.
    fn notify(&self, changes: &[TableChange<'_>]) -> Option<String> {
        let backend = {
            let mut placed = self.write_placed();
            // A step of a table whose device failed: its next call places it there again.
            if placed.home.is_some() && placed.backend.name() == CPU {
                placed.again = true;
            }
            placed.backend.clone()
        };
        let told = catch_unwind(AssertUnwindSafe(|| backend.changes(self.number, changes)));
        if told.is_ok() {
            return None;
        }
        let name = backend.name().to_string();
        self.fall_back_held(
            &backend,
            format!("the {name} backend panicked when told of a change of the table; the CPU answers this table since"),
            format!("the {name} backend failed when told of a change of the table; the CPU answered the call"),
        );
        Some(format!(
            "the {name} backend panicked when told of a change of the table; the CPU answers its calls from now on"
        ))
    }
}

impl Drop for Table {
    fn drop(&mut self) {
        let backend = self.current_backend();
        // A backend that panics when told of the release has nothing more of the table to lose.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            backend.changes(self.number, &[TableChange::Released])
        }));
    }
}

/// `backend`, then the CPU (unless `backend` is the CPU): a placement that always places the table.
fn with_cpu(backend: Arc<dyn AnswerBackend>) -> Vec<Arc<dyn AnswerBackend>> {
    if backend.name() == CPU {
        vec![backend]
    } else {
        vec![backend, Arc::new(CpuBackend)]
    }
}

/// The first backend of `placement` that takes the table, with the reasons of those before it that did not.
fn place(
    number: u64,
    rows: usize,
    capacity: usize,
    placement: &[Arc<dyn AnswerBackend>],
) -> Result<Placed, Error> {
    let mut refused: Vec<String> = Vec::new();
    for backend in placement {
        let opened = catch_unwind(AssertUnwindSafe(|| backend.open(number, rows, capacity)))
            .unwrap_or_else(|_| Err(crate::AnswerFailure("it panicked".to_string())));
        match opened {
            Ok(()) => {
                return Ok(Placed {
                    backend: backend.clone(),
                    reason: (!refused.is_empty()).then(|| refused.join("; ")),
                    failed: None,
                    home: None,
                    tries: 0,
                    again: false,
                })
            }
            Err(failure) => refused.push(format!(
                "the {} backend did not take the table ({failure})",
                backend.name()
            )),
        }
    }
    Err(Error::unavailable(format!(
        "no answer backend of the placement takes a table of {rows} rows for {capacity} column blocks: {}",
        refused.join("; ")
    )))
}

impl HintContext {
    fn new(setup: &NativePublicSetup) -> Result<Self, Error> {
        let p = setup.profile();
        let (d, q) = (p.packing().d(), p.packing().q());
        let lift = LiftContext::new(d, q).map_err(failed)?;
        let polys = lift
            .prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))
            .map_err(failed)?;
        Ok(Self {
            lift,
            polys,
            kept: HintCache::new(setup),
        })
    }
}

/// The value now, in a served block, of the cell a change names (the change's column is the table's).
fn cell_of(block: &ServedBlock, change: &CellBefore) -> u16 {
    block.cells[(change.col as usize % RING) * block.rows + change.row as usize]
}

/// Every cell must be a canonical plaintext of the profile (below p); with 16-bit cells every `u16` is.
fn check_plaintexts(
    setup: &NativePublicSetup,
    mut cells: impl Iterator<Item = u16>,
) -> Result<(), Error> {
    let p = setup.profile().packing().p();
    if p <= u64::from(u16::MAX) && cells.any(|cell| u64::from(cell) >= p) {
        return Err(Error::invalid(format!("a cell is {p} or more")));
    }
    Ok(())
}

/// A build's served blocks, compiled ([`compile_build`]), and what its backend was told of them already.
struct BuildCompiled {
    blocks: Vec<Arc<ServedBlock>>,
    /// The backend was told of the build (`Built`) before its blocks were compiled.
    told_built: bool,
    /// For each block: the backend was told of it (`BlockCompiled`) as its device compiled it.
    told: Vec<bool>,
    /// Why the device did not compile a block (the CPU did), in the blocks' order.
    warnings: Vec<String>,
}

/// What the backend gave for a block of a build it was asked to compile.
type Asked = Option<Result<Arc<ServedBlock>, AnswerFailure>>;

/// Compiles the served blocks of a build (`slots`, the first of table `number`, of `capacity` blocks, placed on
/// `backend`).
///
/// When the backend compiles the table's blocks on its device ([`AnswerBackend::compiles`]), the device compiles them,
/// each asked from a thread of the build's own (`ipir-sp-<backend>-build`; never a worker of a rayon pool), while the
/// build's thread waits: [`crate::device::BUILD_COMPILES_AT_ONCE`] at a time, or, for a build on the build pool (a
/// rebuild or a split while the tables answer), [`crate::device::BUILD_POOL_COMPILES_AT_ONCE`], at the build pool's lower
/// priority, so that the device's calls meanwhile wait about as during a build on the CPU. The backend is told of the build first (`Built`), then of each block the
/// device compiled as it comes (`BlockCompiled`), so that its copy there is installed while the others compile and its
/// bytes leave the memory budget's count: the table answers nothing before its build ends. A block the device did not
/// compile (a failure, no room in the budget, a lost device) is compiled on the CPU after them, on the build's thread and
/// pool, and a warning says why; the build goes on.
///
/// Otherwise (the CPU, a device that compiles no block, or whose compiles the probe refused) the CPU compiles every
/// block, one after another, on the build's thread and pool, as a build always did, and nothing is told here.
fn compile_build(
    number: u64,
    setup: &NativePublicSetup,
    context: &HintContext,
    backend: &Arc<dyn AnswerBackend>,
    capacity: usize,
    slots: &[Slot],
    witness: Option<&Witness>,
) -> Result<BuildCompiled, Error> {
    let rows = setup.profile().rows();
    let n = slots.len();
    let mut built = BuildCompiled {
        blocks: Vec::with_capacity(n),
        told_built: false,
        told: vec![false; n],
        warnings: Vec::new(),
    };
    let mut on_device: Vec<Option<Arc<ServedBlock>>> = vec![None; n];
    let compiles = catch_unwind(AssertUnwindSafe(|| backend.compiles(number))).unwrap_or(false);
    if compiles {
        let name = backend.name().to_string();
        let panicked = || {
            Error::failed(format!(
                "the {name} backend panicked when told of the new table"
            ))
        };
        catch_unwind(AssertUnwindSafe(|| {
            backend.changes(number, &[TableChange::Built { rows, capacity }])
        }))
        .map_err(|_| panicked())?;
        built.told_built = true;
        // The block the device gave is the one asked for: its index, its rows, the very cells given.
        let fits = |block: &Arc<ServedBlock>, index: usize| {
            block.index == index
                && block.rows == rows
                && Arc::ptr_eq(&block.cells, &slots[index].cells)
        };
        let next = AtomicUsize::new(0);
        let asked: Mutex<Vec<(usize, Asked)>> = Mutex::new(Vec::with_capacity(n));
        let told_panicked = AtomicBool::new(false);
        // A build on the build pool gives way to the answers: its device threads take its priority, and it compiles
        // fewer blocks at once.
        let lower = pools::current() == Pool::Build;
        std::thread::scope(|scope| {
            for _ in 0..crate::device::build_compiles_at_once(lower).clamp(1, n) {
                let work = || {
                    if lower {
                        // A refusal leaves the thread at the priority it started with.
                        let _ = crate::priority::lower_current_thread();
                    }
                    loop {
                        let index = next.fetch_add(1, Ordering::SeqCst);
                        let Some(slot) = slots.get(index) else {
                            break;
                        };
                        let result = catch_unwind(AssertUnwindSafe(|| {
                            backend.compile(number, setup, index, &slot.cells)
                        }))
                        .unwrap_or_else(|_| Some(Err(AnswerFailure("it panicked".to_string()))));
                        let mut asked = lock(&asked);
                        if let Some(Ok(block)) = result
                            .as_ref()
                            .filter(|_| !told_panicked.load(Ordering::SeqCst))
                        {
                            if fits(block, index) {
                                // Told at once, one block at a time.
                                let told = catch_unwind(AssertUnwindSafe(|| {
                                    backend.changes(number, &[TableChange::BlockCompiled { block }])
                                }));
                                if told.is_err() {
                                    told_panicked.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        asked.push((index, result));
                    }
                };
                let thread = std::thread::Builder::new().name(format!("ipir-sp-{name}-build"));
                // A thread that cannot be started leaves its blocks to the others, or to the CPU.
                if thread.spawn_scoped(scope, work).is_err() {
                    break;
                }
            }
        });
        if told_panicked.load(Ordering::SeqCst) {
            return Err(panicked());
        }
        let mut asked = asked
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        asked.sort_unstable_by_key(|(index, _)| *index);
        for (index, result) in asked {
            match result {
                None => {}
                Some(Ok(block)) if fits(&block, index) => {
                    built.told[index] = true;
                    on_device[index] = Some(block);
                }
                Some(Ok(_)) => built.warnings.push(format!(
                    "block {index} was compiled on the CPU: the {name} backend gave another block for it"
                )),
                Some(Err(failure)) => built.warnings.push(format!(
                    "block {index} was compiled on the CPU: the {name} backend did not compile it on its device ({failure})"
                )),
            }
        }
    }
    for (index, block) in on_device.into_iter().enumerate() {
        built.blocks.push(match block {
            Some(block) => block,
            // The last served block is the one a growing table writes to: its hints are the ones worth keeping.
            None => Arc::new(compile_cells(
                setup,
                context,
                index,
                slots[index].cells.clone(),
                witness,
                if index + 1 == n {
                    KeptHints::Followed
                } else {
                    KeptHints::Unused
                },
            )?),
        });
    }
    Ok(built)
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Compiles one block alone by the calls upstream's build makes for it: its hints (each column's polynomials dotted
/// with the prepared query polynomials), then its packing state (`NativePreprocessed::build_two_mask`), then its
/// published masks. `witness` notes the threads that compute the hints (tests only).
///
/// With hints kept for this block (`context.kept`) that `kept_hints` lets it use, the hints are not all computed from the
/// cells: each column's cells are compared with the kept cells, and the kept hint is copied (no change), changed in place
/// (a few changed cells) or computed as above (many). The words are the same either way ([`crate::hints`]). With
/// [`KeptHints::Followed`] the block's hints then go with the block as its candidate, when there is a place for one.
fn compile_cells(
    setup: &NativePublicSetup,
    context: &HintContext,
    index: usize,
    cells: Arc<Vec<u16>>,
    witness: Option<&Witness>,
    kept_hints: KeptHints,
) -> Result<ServedBlock, Error> {
    let follows = kept_hints == KeptHints::Followed;
    let kept = (kept_hints != KeptHints::Unused).then_some(&context.kept);
    let start = Instant::now();
    let p = setup.profile();
    let (rows, d) = (p.rows(), p.packing().d());
    let whole = |col: usize| {
        let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
            .chunks_exact(d)
            .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
            .collect();
        context.lift.public_dot(&context.polys, &coeffs)
    };
    let base = kept
        .and_then(|kept| kept.base(index))
        .filter(|(old, columns)| old.len() == cells.len() && columns.len() == d);
    let hints = match &base {
        Some((old, columns)) => {
            let (polys, mask) = (setup.query_masks(), p.packing().q() - 1);
            let recomputed = AtomicUsize::new(0);
            let hints = (0..d)
                .into_par_iter()
                .map(|col| {
                    if let Some(witness) = witness {
                        witness.note();
                    }
                    let (before, after) = (
                        &old[col * rows..(col + 1) * rows],
                        &cells[col * rows..(col + 1) * rows],
                    );
                    let mut hint = columns[col].clone();
                    if Arc::ptr_eq(old, &cells) || before == after {
                        return Ok(hint);
                    }
                    match crate::hints::change_column(&mut hint, before, after, polys, mask) {
                        Some(()) => Ok(hint),
                        None => {
                            recomputed.fetch_add(1, Ordering::Relaxed);
                            whole(col)
                        }
                    }
                })
                .collect::<Result<Vec<_>, _>>()
                .map_err(failed)?;
            if let Some(kept) = kept.filter(|_| follows) {
                kept.count(true, recomputed.into_inner());
            }
            hints
        }
        None => {
            let hints = (0..d)
                .into_par_iter()
                .map(|col| {
                    if let Some(witness) = witness {
                        witness.note();
                    }
                    whole(col)
                })
                .collect::<Result<Vec<_>, _>>()
                .map_err(failed)?;
            if let Some(kept) = kept.filter(|_| follows) {
                kept.count(false, 0);
            }
            hints
        }
    };
    drop(base);
    let hints_time = start.elapsed();
    let pack_start = Instant::now();
    let pre = NativePreprocessed::build_two_mask(setup.packing_setup(), &hints).map_err(failed)?;
    let packing = pack_start.elapsed();
    let masks = published_masks_of(setup, &pre)?;
    let candidate = kept
        .filter(|_| follows)
        .and_then(|kept| kept.candidate(hints));
    Ok(ServedBlock {
        index,
        rows,
        cells,
        pre: Arc::new(pre),
        masks,
        timing: BlockTiming {
            hints: hints_time,
            packing,
            total: start.elapsed(),
        },
        hints: Mutex::new(candidate),
    })
}

/// A block's published masks from its compiled state, as upstream's `NativePublished` writes them: its first mask
/// rounded to the profile's mask width and packed, then its second ([`crate::BLOCK_MASKS_BYTES`]).
fn published_masks_of(
    setup: &NativePublicSetup,
    pre: &NativePreprocessed,
) -> Result<Vec<u8>, Error> {
    let p = setup.profile();
    let q = p.packing().q();
    let bits = p.published_mask_bits();
    let other = pre
        .other_mask()
        .ok_or_else(|| Error::failed("a two-mask compile gave no second mask"))?;
    let mut masks = encode(&down(pre.mask(), q, bits), bits);
    masks.extend(encode(&down(other, q, bits), bits));
    Ok(masks)
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::failed(format!("IPIR+SP: {error}"))
}
