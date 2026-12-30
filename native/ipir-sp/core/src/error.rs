//! The errors of a table, by what the caller does with them.

use std::fmt;

/// What an [`Error`] means for its caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// A request the scheme refuses: its length is not the table's, its magic is not the profile's, its setup
    /// identifier is not the table's, or its payload is not canonical; or a call that is not whole requests. Nothing
    /// was answered. A route answers it as the client's mistake.
    Refused,
    /// A use the table does not allow: a shape the profile refuses, cells of the wrong length, a write outside the
    /// table, a block that cannot be compiled yet, an unknown backend.
    Invalid,
    /// The answering or compiling code failed. The table's state is unchanged.
    Failed,
    /// No answer backend of the setting can serve: none passed its probe, or none listed takes a table (the CPU not
    /// being listed). The probe's report says why.
    Unavailable,
    /// The answer needs the state of an earlier height that is not in memory, and as many calls make such states again as
    /// the process takes ([`crate::past_places`]). Nothing was answered: the same call may be made again later, or at the
    /// latest height, which needs none.
    PastBusy,
}

impl ErrorKind {
    /// The kind's name, as the add-on reports it: `refused`, `invalid`, `failed`, `unavailable` or `past-busy`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Refused => "refused",
            Self::Invalid => "invalid",
            Self::Failed => "failed",
            Self::Unavailable => "unavailable",
            Self::PastBusy => "past-busy",
        }
    }
}

/// An error of this crate: its kind and a text saying what happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
    kind: ErrorKind,
    message: String,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub(crate) fn refused(message: impl fmt::Display) -> Self {
        Self::new(ErrorKind::Refused, message.to_string())
    }

    pub(crate) fn invalid(message: impl fmt::Display) -> Self {
        Self::new(ErrorKind::Invalid, message.to_string())
    }

    pub(crate) fn failed(message: impl fmt::Display) -> Self {
        Self::new(ErrorKind::Failed, message.to_string())
    }

    pub(crate) fn unavailable(message: impl fmt::Display) -> Self {
        Self::new(ErrorKind::Unavailable, message.to_string())
    }

    pub(crate) fn past_busy(message: impl fmt::Display) -> Self {
        Self::new(ErrorKind::PastBusy, message.to_string())
    }

    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}
