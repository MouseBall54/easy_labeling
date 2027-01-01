// auto_label_folder's search in Rust (crates/el-core/src/auto_label.rs): the page sends the example images with the
// person's boxes and the images to label; Rust returns the boxes and doubts per image, null where the page must decode
// the image. Progress and cancellation go through jobs.rs.

use crate::jobs::{Job, CANCELLED};
use el_core::auto_label::{label_folder, Folder, FolderExample};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoLabelRequest {
    job_id: String,
    examples: Vec<FolderExample>,
    images: Vec<PathBuf>,
}

/// Null when the examples cannot be used here.
#[tauri::command]
pub async fn auto_label_folder(request: AutoLabelRequest) -> Result<Option<Folder>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let job = Job::start(&request.job_id, request.images.len());
        let result = label_folder(&request.examples, &request.images, || job.cancelled(), || job.advance());
        if job.cancelled() {
            Err(CANCELLED.to_string())
        } else {
            Ok(result)
        }
    })
    .await
    .map_err(|error| error.to_string())?
}
