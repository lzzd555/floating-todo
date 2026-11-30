//! Native Home Screen widget projection and transactional store (used by Android JNI and unit tests).

pub mod date;
#[cfg(target_os = "android")]
pub mod ffi;
pub mod projection;
pub mod store;
