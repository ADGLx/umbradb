//! The seam between a table and what answers its requests: "answer these requests against this state of this
//! table". The CPU's implementation is [`CpuBackend`], which answers all of a call's requests in one pass over the
//! table with upstream's words; a device backend does the same on its device behind the same trait.
//!
//! A backend is one per process and kind (`cpu`, `cuda`, `metal`, `wgpu`), shared by the tables
//! placed on it, which it tells apart by their numbers. A table's part on a backend lives from [`AnswerBackend::open`]
//! (allocated once, for the table's capacity, or refused) to [`TableChange::Released`]; between the two the backend is
//! told of every block set and of the count of blocks served, one call a step ([`AnswerBackend::changes`]), and answers
//! whole calls ([`AnswerBackend::answer_encoded`]). A backend whose device compiles column blocks is asked for each
//! block of a table placed on it: the blocks of its build, and each block compiled alone or prepared aside
//! ([`AnswerBackend::compile`]); the CPU compiles every other.

use crate::{CheckedRequest, ServedBlock, TableView};
use ipir_native_client::wire::{down, encode, packed_len};
use ipir_sp::native::NativePublicSetup;
use rayon::prelude::*;
use reinspiring::{native_kernel::PreparedU16Query, ReinspiringError};
use std::fmt;
use std::sync::Arc;

/// The name of the CPU backend.
pub const CPU: &str = "cpu";

/// Why a backend could not answer a call, or could not take a table. It is not a refusal: every request was checked
/// before the backend saw it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnswerFailure(pub String);

impl fmt::Display for AnswerFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<ReinspiringError> for AnswerFailure {
    fn from(error: ReinspiringError) -> Self {
        Self(format!("IPIR+SP: {error}"))
    }
}

/// A change of a table, as it passes through [`AnswerBackend::changes`] (and, by default, [`AnswerBackend::changed`]).
/// Changes of one table arrive in the order they happen, under the table's lock, before any answer can see them; a
/// backend keeps what it needs (a device's copy of a block, to upload later) and returns quickly: a change can be made
/// on the JavaScript thread.
#[derive(Clone, Copy)]
pub enum TableChange<'a> {
    /// The table was allocated: its rows and its capacity in column blocks. Its blocks follow, one by one.
    Built { rows: usize, capacity: usize },
    /// A column block was compiled, for the first time or again; it replaces the block of that index. A backend may
    /// keep the block (it is shared with the answers in flight) until its device copy is made.
    BlockCompiled { block: &'a Arc<ServedBlock> },
    /// The count of served blocks (the first ones) is now `blocks`: answers cover `blocks × RING` columns.
    Served { blocks: usize },
    /// The table is gone, or answered by another backend from now on; nothing of it will be asked here again.
    Released,
}

/// A call's answers as a backend gives them: each request's coefficients rounded to the profile's answer width and
/// packed, laid end to end in the requests' order (the answers' 68-byte heads are the table's).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Encoded {
    /// The answers' packed coefficients, one body a request, end to end.
    pub bodies: Vec<u8>,
    /// The backend that answered, when this one handed the call to another (the CPU) without failing: a call whose
    /// view of the table the device no longer holds, or whose scratch memory does not fit the budget.
    pub by: Option<String>,
    /// What the caller should know.
    pub warnings: Vec<String>,
    /// The device's own time for the call, in milliseconds, when the backend times its calls.
    pub device_ms: Option<f64>,
}

/// What a backend says of a call when the call is made, before it is queued ([`AnswerBackend::ask`]).
#[derive(Default)]
pub struct Ask {
    /// Whether the call should be answered by the device: queued for a thread that waits on the device, not for the
    /// CPU's pool. False for a call the CPU will answer (on the CPU's backend, or a device's call it cannot take).
    pub on_device: bool,
    /// What the backend keeps for the call until it is answered (dropped then): a device does not replace the blocks
    /// a call was made against while such a call waits.
    pub hold: Option<Box<dyn Send>>,
}

/// What answers a table's requests.
pub trait AnswerBackend: Send + Sync {
    /// The backend's name (`cpu` for [`CpuBackend`]).
    fn name(&self) -> &str;

    /// Answers every request of a call against `table`'s served blocks: for each request, in order, the answer's
    /// `cols` coefficients modulo q (before the rounding and encoding that every backend shares).
    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure>;

    /// A change of the table `table` (a number unique in the process). The CPU keeps nothing apart from the table.
    ///
    /// It is called under the table's lock, with answers and the JavaScript thread's calls on the table waiting: it
    /// must not block. A device's upload is queued and returns at once; the device catches up before it answers.
    fn changed(&self, _table: u64, _change: TableChange<'_>) {}

    /// The changes of one step of the table `table`, in the order they happen, in one call: a build (`Built`, each
    /// block, `Served`), a block put in place (`BlockCompiled`, then `Served` when it was the first past the served
    /// ones), a set of prepared blocks served together (each block, then `Served` when the count rose), a release
    /// (`Released`). The step is in place, whole, before the call, under the table's lock, so a backend sees a set of
    /// blocks served together at once; like [`AnswerBackend::changed`], it must not block.
    ///
    /// A build whose blocks this backend compiles ([`AnswerBackend::compiles`]) is told in several calls, one at a time
    /// and in order, before the table can be asked anything: `Built` before its blocks are compiled, each block the
    /// device compiled as it comes, then the blocks the CPU compiled and `Served`.
    ///
    /// A panic in it does not undo the step: the table marks its backend failed, and the CPU answers its calls from
    /// then on, each with a warning; a build whose backend panics fails. By default it passes each change to
    /// [`AnswerBackend::changed`], in order.
    fn changes(&self, table: u64, changes: &[TableChange<'_>]) {
        for &change in changes {
            self.changed(table, change);
        }
    }

    /// Takes table `table`, of `rows` rows allocated for `capacity` column blocks, before its blocks are set: a device
    /// backend allocates the table's memory here, once, for the whole capacity, or refuses it (the table then goes to
    /// the next backend of its placement). The CPU takes every table.
    fn open(&self, _table: u64, _rows: usize, _capacity: usize) -> Result<(), AnswerFailure> {
        Ok(())
    }

    /// Answers a call as [`AnswerBackend::answer`] does, rounded and packed: what the table puts after each answer's
    /// head. By default [`AnswerBackend::answer`], then the rounding and the packing on the host; a device backend
    /// rounds and packs on the device. A failure moves the table to the CPU for good.
    fn answer_encoded(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Encoded, AnswerFailure> {
        let coefficients = self.answer(table, requests)?;
        Ok(Encoded {
            bodies: encode_answers(table, requests.len(), &coefficients)?,
            ..Encoded::default()
        })
    }

    /// Bytes this backend holds on its device for table `table` (0 for the CPU, and for a table it does not hold).
    fn device_bytes(&self, _table: u64) -> u64 {
        0
    }

    /// A call of `requests` requests made to table `table` against its served blocks `blocks`, when it is made: where
    /// it should be queued, and what the backend keeps for it until it is answered. It must not block: it is called
    /// on the JavaScript thread. By default the CPU's pool, nothing kept.
    fn ask(&self, _table: u64, _blocks: &[Arc<ServedBlock>], _requests: usize) -> Ask {
        Ask::default()
    }

    /// Why this backend's device can no longer be used, once it was lost (a driver reset, a card removed): no table is
    /// placed on it again until the process restarts. `None` for a backend without a device, or whose device works.
    fn lost(&self) -> Option<String> {
        None
    }

    /// Errors this backend's device reported outside any table's work (they failed no table), the latest few: for the
    /// operator's report.
    fn device_errors(&self) -> Vec<String> {
        Vec::new()
    }

    /// Whether this backend compiles table `table`'s column blocks on its device now ([`AnswerBackend::compile`]): the
    /// table's block work then runs on a thread of its own, which may wait for the device, instead of on rayon's pool;
    /// asked right after the table was placed here, it says whether the device compiles the table's build. It must not
    /// block: it is called on the JavaScript thread. False by default.
    fn compiles(&self, _table: u64) -> bool {
        false
    }

    /// Compiles column block `index` of table `table` (of public setup `setup`) from `cells` (`rows × RING`,
    /// column-major) on the backend's device, when the backend compiles blocks. `None` by default, and when it does not
    /// compile this one: the CPU compiles it, nothing said. `Some(Ok(block))`: a served block equal in every byte to
    /// the CPU's compile of the same cells (its compiled state and masks read back from the device, its cells `cells`
    /// itself), whose copy the device already holds, so the step that serves it copies nothing of it from the host.
    /// `Some(Err(why))`: the device could not (a failure, no room in the memory budget, a lost device); the CPU
    /// compiles the block, and the table says why in a warning. Called without the table's lock, on a thread that may
    /// wait for the device, never on a rayon worker; for a build, several at once (one block each), on threads of the
    /// build's own.
    fn compile(
        &self,
        _table: u64,
        _setup: &NativePublicSetup,
        _index: usize,
        _cells: &Arc<Vec<u16>>,
    ) -> Option<Result<Arc<ServedBlock>, AnswerFailure>> {
        None
    }
}

/// Rounds and packs `count` answers' coefficients as upstream's server does (`wire::down`, then `wire::encode` at the
/// profile's answer width), end to end. Fails when the coefficients are not `count` answers of the view's columns.
pub fn encode_answers(
    table: &TableView<'_>,
    count: usize,
    coefficients: &[Vec<u64>],
) -> Result<Vec<u8>, AnswerFailure> {
    encode_coefficients(table.setup(), table.cols(), count, coefficients)
}

/// [`encode_answers`] for answers of `cols` columns from a table of `setup`.
pub(crate) fn encode_coefficients(
    setup: &NativePublicSetup,
    cols: usize,
    count: usize,
    coefficients: &[Vec<u64>],
) -> Result<Vec<u8>, AnswerFailure> {
    if coefficients.len() != count || coefficients.iter().any(|body| body.len() != cols) {
        return Err(AnswerFailure(format!(
            "answers of the wrong shape: {} answers of {:?} coefficients for {count} requests of {cols} columns",
            coefficients.len(),
            coefficients.first().map(Vec::len)
        )));
    }
    let p = setup.profile();
    let (q, bits) = (p.packing().q(), p.response_bits());
    let mut bodies = Vec::with_capacity(count * packed_len(cols, bits));
    for body in coefficients {
        bodies.extend(encode(&down(body, q, bits), bits));
    }
    Ok(bodies)
}

/// The CPU's answer: every request of a call in one pass over the table ([`crate::cpu`]), on the current rayon pool.
/// Its words are those of upstream's answer, one request after another ([`CpuBackend::answer_each`]).
#[derive(Clone, Copy, Debug, Default)]
pub struct CpuBackend;

impl AnswerBackend for CpuBackend {
    fn name(&self) -> &str {
        CPU
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        match crate::cpu::answer(table, requests, crate::cpu::Packing::Auto) {
            Some(answers) => answers,
            None => self.answer_each(table, requests),
        }
    }
}

impl CpuBackend {
    /// The one-pass answer with every block's packing computed as `packing` says, whatever the host; `None` when the
    /// table's modulus is not a power of two. For the check, on one host, of the paths another host takes. Not part of
    /// the API.
    #[doc(hidden)]
    pub fn answer_packed(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
        packing: crate::cpu::Packing,
    ) -> Option<Result<Vec<Vec<u64>>, AnswerFailure>> {
        crate::cpu::answer(table, requests, packing)
    }

    /// Upstream's answer on the CPU, one request after another: per request, the first pass over every served column
    /// (`PreparedU16Query::dot`, as `NativeServer::respond` scans on hosts that keep the column-major layout), then
    /// every block's packing (`prepare_keys`, `prepare_pack`, `finish_two_mask`), on the current rayon pool. Each
    /// request reads the whole table from memory. What [`AnswerBackend::answer`] is checked against, and the answer
    /// of a table whose modulus is not a power of two.
    pub fn answer_each(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        requests
            .iter()
            .map(|request| answer_one(table, request))
            .collect()
    }
}

fn answer_one(table: &TableView<'_>, request: &CheckedRequest) -> Result<Vec<u64>, AnswerFailure> {
    let rows = table.rows();
    let blocks = table.blocks();
    let first = blocks
        .first()
        .ok_or_else(|| AnswerFailure("the table serves no column block".into()))?;
    let d = first.width();
    let q = table.setup().profile().packing().q();
    let query = PreparedU16Query::new(request.query(), q)?;
    let mut first_pass = vec![0u64; blocks.len() * d];
    first_pass
        .par_chunks_mut(d)
        .zip(blocks.par_iter())
        .for_each(|(out, block)| {
            out.par_iter_mut()
                .zip(block.cells().par_chunks_exact(rows))
                .for_each(|(out, column)| *out = query.dot(column))
        });
    let keys = first.preprocessed().prepare_keys(request.keys())?;
    let bodies = blocks
        .par_iter()
        .zip(first_pass.par_chunks_exact(d))
        .map(|(block, pass)| -> Result<Vec<u64>, AnswerFailure> {
            let pending = block.preprocessed().prepare_pack(&keys)?;
            Ok(pending.finish_two_mask(pass)?.rows().2.to_vec())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(bodies.into_iter().flatten().collect())
}

/// The backends this build has, by name, in the order a server tries them: `cuda` when built with its feature (`cuda-13`
/// or `cuda-12`), `metal` on macOS when built with the feature of that name, `wgpu` when built with the feature of that
/// name, then the CPU. (A known name this build lacks is reported as not built: [`crate::probe`].)
pub fn backends() -> Vec<&'static str> {
    let mut built = Vec::new();
    if cfg!(feature = "cuda") {
        built.push(crate::probe::CUDA);
    }
    if cfg!(all(feature = "metal", target_os = "macos")) {
        built.push(crate::probe::METAL);
    }
    if cfg!(feature = "wgpu") {
        built.push(crate::probe::WGPU);
    }
    built.push(CPU);
    built
}

/// The CPU backend by its name. A device backend is opened by the probe ([`crate::Backends::probe`]), which proves
/// its device first; this gives none.
pub fn backend(name: &str) -> Option<Arc<dyn AnswerBackend>> {
    match name {
        CPU => Some(Arc::new(CpuBackend)),
        _ => None,
    }
}
