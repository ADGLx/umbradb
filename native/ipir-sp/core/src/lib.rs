//! The server's half of IPIR+SP for the private sync: tables of the profile `ipir-sp-1` as this design needs them.
//!
//! A [`Table`] is allocated for a capacity of column blocks (its rows fixed, its columns up to the capacity), of which
//! only the blocks holding records are compiled, answered and published (its *served* blocks, always the first ones).
//! Its cells are written in place ([`Table::write`]); one block is compiled alone, again after its cells changed or
//! for the first time when records reach it ([`Table::compile_block`]); a call of several requests is answered at once
//! ([`Table::respond`]).
//!
//! A chain block that changes several column blocks of a table publishes them together: each is compiled aside
//! ([`Table::prepare_block`], from its new cells or the runs written into it), then all are served in one step under
//! the table's lock ([`Table::serve`]), so an answer sees all of them or none. An answer works on the served blocks
//! of the moment it was asked ([`Table::snapshot`], [`Table::respond_at`]).
//!
//! A compile and a preparation take the cells they compile when they are asked for, and the work runs apart:
//! [`Table::begin_compile`], [`Table::compile_aside`] and [`Table::put_compiled`]; [`Table::begin_prepare`] and
//! [`Table::finish_prepare`]. A caller that compiles on another thread takes the cells on its own thread, so a write
//! that follows does not reach the compile, and puts the block in place where it chooses.
//!
//! Every change of what answers see raises the table's generation ([`Table::generation`]); an answer
//! ([`Answers::generation`]) and a snapshot's masks ([`Snapshot::block_masks`], [`Snapshot::published_masks`]) carry
//! the generation they were read at, so a caller pairs an answer with the masks that decode it.
//!
//! A table answers at earlier heights too ([`past`]): a serve hands back the compiled blocks it replaced, which a
//! [`PastBlock`] keeps (their compiled state in memory until it is let go, and made again when an answer needs it), a
//! preparation gives the cells its runs replaced ([`PreparedBlock::replaced`]), and [`Table::take_past`] with
//! [`Table::respond_past`] answers a call as the table was before the cells written since, from the current cells, those
//! cells taken back and each changed block packed with its state of then, on the CPU whatever backend answers the
//! table's calls. The caller keeps the heights; the crate knows none.
//!
//! Every table's setup is the one without the column count, with 32 zero bytes as seed and snapshot (the wallet's
//! crate, `ipir-sp-client`): it depends on the rows alone, so a block's compiled state and masks are the same whatever
//! the table's width, and a table grows by a block without touching the others. A table's answers, masks and compiled
//! blocks are byte-equal to what upstream's `NativeServer::build` and `respond` give for the same cells and setup
//! (the tests check it at every step).
//!
//! What later answer backends attach to:
//!
//! - [`AnswerBackend`]: answers every request of a call against one state of a table ([`TableView`]); the CPU's is
//!   [`CpuBackend`]. A request is checked before it reaches a backend ([`CheckedRequest`]), so a refusal is the same
//!   whatever answers. A backend's failure is not a refusal, and a table keeps its CPU state, so [`Table::respond`]
//!   falls back to the CPU, with a warning, when another backend fails.
//! - [`TableChange`]: every change of a table (built, a block compiled, the count of served blocks, released) passes
//!   through [`AnswerBackend::changed`], under the table's lock.
//! - [`ServedBlock`]: a compiled block's cells, column-major, and its compiled matrix as signed 32-bit words with
//!   their width ([`ServedBlock::matrix_words`]).
//!
//! A build ([`Table::build`]) and a block's compile run on the current rayon pool: nothing on their path names the
//! global pool, so a caller chooses the pool by calling them inside `ThreadPool::install`.
//!
//! Two pools ([`pools`]): answers and a block's compile run on rayon's global pool, the main pool; full builds go to
//! a second pool of a quarter of the cores whose threads run at a lower priority ([`pools::spawn_build`]), so that a
//! build gives way to answers. A table's bytes are the same whichever pool built it.
//!
//! `unsafe` code is denied but in four places: the private module of the two system calls a thread's priority takes on
//! Linux and on macOS, [`metal`]'s calls into Metal, [`cuda`]'s calls into CUDA, and, on x86-64, the CPU answer's two
//! calls into its loop compiled for AVX2 and for AVX-512, made after the CPU said it has them.
//! The answer backends ([`probe`]): `cpu`, always; `cuda` with the feature `cuda-13` or `cuda-12` ([`cuda`]: an NVIDIA
//! card through CUDA, called directly); `metal` on macOS with the feature of that name ([`metal`]: Apple's GPU through
//! Metal, called directly); `wgpu` with the feature of that name ([`gpu`]: Metal on macOS, Vulkan on Linux). A process
//! probes the backends its setting lists, in order (`cuda,metal,wgpu,cpu` by default), at its first use
//! ([`Backends::probe`]); a table is placed on the first that passed and takes it ([`Table::build_placed`],
//! [`Backends::placement`]). Every backend gives the same bytes.

#![deny(unsafe_code)]

mod backend;
mod cpu;
#[cfg(feature = "cuda")]
pub mod cuda;
pub mod device;
mod error;
#[cfg(feature = "wgpu")]
pub mod gpu;
mod hints;
mod lane;
#[cfg(all(feature = "metal", target_os = "macos"))]
pub mod metal;
mod past;
pub mod pools;
mod priority;
pub mod probe;
mod request;
mod table;
mod together;

pub use backend::{
    backend, backends, encode_answers, AnswerBackend, AnswerFailure, Ask, CpuBackend, Encoded,
    TableChange, CPU,
};
#[doc(hidden)]
pub use cpu::Packing as CpuPacking;
pub use error::{Error, ErrorKind};
pub use hints::{HintsInfo, CANDIDATES as HINT_CANDIDATES, CROSSOVER as HINT_CROSSOVER, HINTS_ENV};
pub use past::{
    before_making as before_making_past, places as past_places, places_for as past_places_for,
    places_taken as past_places_taken, set_places as set_past_places, CellBefore, PastBlock,
    PastCall, PastInfo, PastStarted, MOST_PLACES, PAST_THREAD,
};
pub use pools::{Pool, PoolStatus};
pub use priority::Priority;
pub use probe::{Backends, ProbeReport, Settings};
pub use request::CheckedRequest;
pub use table::{
    Answers, AskedCall, BlockTiming, CompileJob, CompiledAside, CompiledBlock, MatrixWords,
    PrepareJob, PreparedBlock, Run, ServedBlock, ServedSet, Snapshot, Table, TableInfo, TableView,
};

use ipir_sp_client::{check_shape, profile, TableSetup};

/// Bytes of one served block's published masks, with no header: the block's first mask, then its second, each one
/// coefficient a column at [`profile::MASK_BITS`] bits (2 × 7,424 = 14,848).
pub const BLOCK_MASKS_BYTES: usize = 2 * MASK_PART_BYTES;

/// Bytes of one of a block's two masks: `RING` coefficients of `MASK_BITS` bits (7,424).
pub const MASK_PART_BYTES: usize = profile::RING * profile::MASK_BITS / 8;

/// The most requests one call holds: the profile's `callRequests`. A wallet's full call has this many; a short call
/// 1 or more. A call of more is refused before any request of it is read.
pub const CALL_REQUESTS: usize = 32;

/// The magic of a table's published masks file (rounded masks), as upstream writes it.
pub const MASKS_MAGIC: &[u8; 4] = b"RNP3";

/// The magic of an answer of a two-mask profile, as upstream writes it.
pub const ANSWER_MAGIC: &[u8; 4] = b"RNR2";

/// The setup identifier of every table of `rows` rows (it does not depend on the column count).
pub fn setup_id(rows: usize) -> Result<[u8; 32], Error> {
    Ok(TableSetup::new(rows, profile::RING)
        .map_err(Error::invalid)?
        .id())
}

/// The byte lengths of a table's request, answer and masks file, and of one block's masks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sizes {
    pub request_bytes: usize,
    pub response_bytes: usize,
    pub masks_bytes: usize,
    pub block_masks_bytes: usize,
}

/// The byte lengths for a `rows × cols` table. Fails on a shape the profile refuses.
pub fn sizes(rows: usize, cols: usize) -> Result<Sizes, Error> {
    check_shape(rows, cols).map_err(Error::invalid)?;
    Ok(Sizes {
        request_bytes: profile::request_bytes(rows),
        response_bytes: profile::response_bytes(cols),
        masks_bytes: profile::masks_bytes(cols),
        block_masks_bytes: BLOCK_MASKS_BYTES,
    })
}
