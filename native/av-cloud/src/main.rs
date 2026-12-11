//! av-cloud: AssetVault's Windows cloud files helper.
//!
//! Registers a folder as a cloud sync root (the mechanism OneDrive uses), creates placeholder
//! files that take no disk space, and hands file contents to Windows when a program opens one.
//! It knows nothing about Google Drive: AssetVault (the Electron main process) talks to it over
//! stdin/stdout, one JSON object per line.
//!
//! Commands (stdin), each with a `seq` echoed in the reply:
//!   {"cmd":"register","root":"C:\\…","account":"me@x","name":"AssetVault","version":"0.1.0","icon":"C:\\…\\AssetVault.exe,0"}
//!   {"cmd":"connect","root":"C:\\…"}
//!   {"cmd":"create","dir":"C:\\…\\Modele","items":[{"name":"a.fbx","id":"<drive id>","size":123,"mtime":1700000000000,"dir":false}]}
//!   {"cmd":"transfer","req":1,"file":"C:\\temp\\part","upto":4194304,"done":false}
//!   {"cmd":"fail","req":1}
//!   {"cmd":"roots"}
//!   {"cmd":"unregister","root":"C:\\…"}
//! Events (stdout): {"event":"fetch","req":1,"id":"<drive id>","path":"C:\\…","size":123,"process":"blender.exe"}
//!                  {"event":"cancel","req":1}
#![allow(non_snake_case)]

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::File;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
use windows::Foundation::Collections::IVectorView;
use windows::Storage::Provider::*;
use windows::Storage::{IStorageFolder, StorageFolder};
use windows::Storage::Streams::DataWriter;
use windows::Win32::Foundation::{ERROR_SHARING_VIOLATION, GENERIC_READ, HANDLE, NTSTATUS};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::Storage::CloudFilters::*;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetFileAttributesW, GetVolumeInformationW, GetVolumePathNameW, ReadDirectoryChangesW, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_GENERIC_READ,
    FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_INFORMATION, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, WRITE_DAC,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

/// Data is handed to Windows in pieces of this size; all but the last must be 4 KiB aligned.
const CHUNK: u64 = 4 * 1024 * 1024;
const STATUS_UNSUCCESSFUL: i32 = 0xC000_0001u32 as i32;
const ERROR_ALREADY_EXISTS_HR: i32 = 0x8007_00B7u32 as i32;
/// FILETIME of 1970-01-01, in 100 ns units.
const UNIX_EPOCH_FILETIME: i64 = 116_444_736_000_000_000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
const FILE_ATTRIBUTE_READONLY: u32 = 0x1;
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
const FILE_ATTRIBUTE_PINNED: u32 = 0x80000;
const FILE_ATTRIBUTE_UNPINNED: u32 = 0x100000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x400000;

/// A FETCH_DATA request from Windows that AssetVault has not finished yet.
struct Pending {
    connection: i64,
    transfer: i64,
    request: i64,
    size: i64,
    /// Bytes already handed to Windows.
    sent: i64,
}

static OUT: Mutex<()> = Mutex::new(());
static PENDING: OnceLock<Mutex<HashMap<u64, Pending>>> = OnceLock::new();
static NEXT_REQ: AtomicU64 = AtomicU64::new(1);
static CONNECTIONS: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();

fn pending() -> &'static Mutex<HashMap<u64, Pending>> {
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn connections() -> &'static Mutex<HashMap<String, i64>> {
    CONNECTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn emit(v: Value) {
    let _guard = OUT.lock().unwrap();
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn from_wide(p: PCWSTR) -> String {
    if p.is_null() {
        String::new()
    } else {
        p.to_string().unwrap_or_default()
    }
}

fn current_user_sid() -> windows::core::Result<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let mut len = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut len);
        let mut buf = vec![0u8; len as usize];
        GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr() as *mut c_void), len, &mut len)?;
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut sid)?;
        Ok(sid.to_string().unwrap_or_default())
    }
}

// ---- Callbacks from Windows (run on system threads; they must return quickly) -------------

unsafe extern "system" fn on_fetch_data(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let fetch = (*params).Anonymous.FetchData;
    let id = if info.FileIdentity.is_null() {
        String::new()
    } else {
        let bytes = std::slice::from_raw_parts(info.FileIdentity as *const u8, info.FileIdentityLength as usize);
        String::from_utf8_lossy(bytes).into_owned()
    };
    let process = if info.ProcessInfo.is_null() { String::new() } else { from_wide((*info.ProcessInfo).ImagePath) };
    let req = NEXT_REQ.fetch_add(1, Ordering::SeqCst);
    pending().lock().unwrap().insert(
        req,
        Pending { connection: info.ConnectionKey.0, transfer: info.TransferKey, request: info.RequestKey, size: info.FileSize, sent: 0 },
    );
    emit(json!({
        "event": "fetch",
        "req": req,
        "id": id,
        "path": from_wide(info.NormalizedPath),
        "size": info.FileSize,
        "offset": fetch.RequiredFileOffset,
        "length": fetch.RequiredLength,
        "process": process.rsplit('\\').next().unwrap_or(""),
    }));
}

unsafe extern "system" fn on_cancel_fetch(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
    let transfer = (*info).TransferKey;
    let mut map = pending().lock().unwrap();
    let reqs: Vec<u64> = map.iter().filter(|(_, p)| p.transfer == transfer).map(|(k, _)| *k).collect();
    for req in reqs {
        map.remove(&req);
        emit(json!({"event": "cancel", "req": req}));
    }
}

/// A placeholder is about to be renamed or moved. We allow it at once and tell AssetVault, which
/// repeats it on Drive once it has happened.
unsafe extern "system" fn on_rename(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let rename = (*params).Anonymous.Rename;
    let id = if info.FileIdentity.is_null() {
        String::new()
    } else {
        String::from_utf8_lossy(std::slice::from_raw_parts(info.FileIdentity as *const u8, info.FileIdentityLength as usize)).into_owned()
    };
    emit(json!({
        "event": "rename",
        "from": from_wide(info.NormalizedPath),
        "to": from_wide(rename.TargetPath),
        "id": id,
        "dir": rename.Flags.0 & CF_CALLBACK_RENAME_FLAG_IS_DIRECTORY.0 != 0,
        "targetInScope": rename.Flags.0 & CF_CALLBACK_RENAME_FLAG_TARGET_IN_SCOPE.0 != 0,
    }));
    let op = CF_OPERATION_INFO {
        StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
        Type: CF_OPERATION_TYPE_ACK_RENAME,
        ConnectionKey: info.ConnectionKey,
        TransferKey: info.TransferKey,
        CorrelationVector: std::ptr::null(),
        SyncStatus: std::ptr::null(),
        RequestKey: info.RequestKey,
    };
    let header = std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous);
    let mut ack = CF_OPERATION_PARAMETERS {
        ParamSize: (header + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_3>()) as u32,
        Anonymous: CF_OPERATION_PARAMETERS_0 { AckRename: CF_OPERATION_PARAMETERS_0_3 { Flags: CF_OPERATION_ACK_RENAME_FLAG_NONE, CompletionStatus: NTSTATUS(0) } },
    };
    if let Err(e) = CfExecute(&op, &mut ack) {
        emit(json!({"event": "error", "message": format!("ACK_RENAME: {e}")}));
    }
}

/// A placeholder is about to be deleted. We allow it and tell AssetVault, which decides (after a
/// quiet moment: programs delete and recreate files when saving) whether Drive should follow.
unsafe extern "system" fn on_delete(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let flags = (*params).Anonymous.Delete.Flags;
    emit(json!({
        "event": "delete",
        "path": from_wide(info.NormalizedPath),
        "dir": flags.0 & CF_CALLBACK_DELETE_FLAG_IS_DIRECTORY.0 != 0,
        "undelete": flags.0 & CF_CALLBACK_DELETE_FLAG_IS_UNDELETE.0 != 0,
    }));
    let op = CF_OPERATION_INFO {
        StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
        Type: CF_OPERATION_TYPE_ACK_DELETE,
        ConnectionKey: info.ConnectionKey,
        TransferKey: info.TransferKey,
        CorrelationVector: std::ptr::null(),
        SyncStatus: std::ptr::null(),
        RequestKey: info.RequestKey,
    };
    let header = std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous);
    let mut ack = CF_OPERATION_PARAMETERS {
        ParamSize: (header + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_2>()) as u32,
        Anonymous: CF_OPERATION_PARAMETERS_0 { AckDelete: CF_OPERATION_PARAMETERS_0_2 { Flags: CF_OPERATION_ACK_DELETE_FLAG_NONE, CompletionStatus: NTSTATUS(0) } },
    };
    if let Err(e) = CfExecute(&op, &mut ack) {
        emit(json!({"event": "error", "message": format!("ACK_DELETE: {e}")}));
    }
}

static CALLBACKS: [CF_CALLBACK_REGISTRATION; 5] = [
    CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_DELETE, Callback: Some(on_delete) },
    CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_DATA, Callback: Some(on_fetch_data) },
    CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback: Some(on_cancel_fetch) },
    CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_RENAME, Callback: Some(on_rename) },
    CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NONE, Callback: None },
];

// ---- Operations --------------------------------------------------------------------------

fn transfer_params(status: i32, buffer: *const c_void, offset: i64, length: i64) -> CF_OPERATION_PARAMETERS {
    // ParamSize covers the header and the TransferData member only, as CF_SIZE_OF_OP_PARAM does.
    let header = std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous);
    CF_OPERATION_PARAMETERS {
        ParamSize: (header + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_6>()) as u32,
        Anonymous: CF_OPERATION_PARAMETERS_0 {
            TransferData: CF_OPERATION_PARAMETERS_0_6 {
                Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
                CompletionStatus: NTSTATUS(status),
                Buffer: buffer,
                Offset: offset,
                Length: length,
            },
        },
    }
}

fn op_info(p: &Pending) -> CF_OPERATION_INFO {
    CF_OPERATION_INFO {
        StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
        Type: CF_OPERATION_TYPE_TRANSFER_DATA,
        ConnectionKey: CF_CONNECTION_KEY(p.connection),
        TransferKey: p.transfer,
        CorrelationVector: std::ptr::null(),
        SyncStatus: std::ptr::null(),
        RequestKey: p.request,
    }
}

/// Hands Windows the bytes of `file` that have arrived so far (up to `upto`, or all when `done`).
fn transfer(req: u64, file: &str, upto: i64, done: bool) -> Result<Value, String> {
    let mut map = pending().lock().unwrap();
    let p = map.get_mut(&req).ok_or("unknown or cancelled request")?;
    let end = if done { p.size } else { (upto.min(p.size) / 4096) * 4096 };
    if end > p.sent {
        let mut f = File::open(file).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(p.sent as u64)).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; CHUNK as usize];
        while p.sent < end {
            let want = ((end - p.sent) as u64).min(CHUNK) as usize;
            f.read_exact(&mut buf[..want]).map_err(|e| format!("read {file}: {e}"))?;
            let info = op_info(p);
            let mut params = transfer_params(0, buf.as_ptr() as *const c_void, p.sent, want as i64);
            unsafe { CfExecute(&info, &mut params) }.map_err(|e| format!("CfExecute: {e}"))?;
            p.sent += want as i64;
        }
    }
    let sent = p.sent;
    if done || sent >= p.size {
        map.remove(&req);
    }
    Ok(json!({"sent": sent}))
}

fn fail(req: u64) -> Result<Value, String> {
    let p = pending().lock().unwrap().remove(&req).ok_or("unknown or cancelled request")?;
    let info = op_info(&p);
    let mut params = transfer_params(STATUS_UNSUCCESSFUL, std::ptr::null(), p.sent, p.size - p.sent);
    unsafe { CfExecute(&info, &mut params) }.map_err(|e| format!("CfExecute: {e}"))?;
    Ok(json!({}))
}

#[derive(Deserialize)]
struct Entry {
    name: String,
    id: String,
    #[serde(default)]
    size: i64,
    #[serde(default)]
    mtime: i64,
    #[serde(default)]
    dir: bool,
    #[serde(default)]
    readonly: bool,
}

/// Creates placeholders (no data on disk) in `dir`; existing names are left alone.
fn create(dir: &str, items: Vec<Entry>) -> Result<Value, String> {
    if items.is_empty() {
        return Ok(json!({"created": 0, "existing": 0, "errors": []}));
    }
    let names: Vec<Vec<u16>> = items.iter().map(|e| wide(&e.name)).collect();
    let ids: Vec<Vec<u8>> = items.iter().map(|e| e.id.as_bytes().to_vec()).collect();
    let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = items
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let time = UNIX_EPOCH_FILETIME + e.mtime * 10_000;
            let mut attrs = if e.dir { FILE_ATTRIBUTE_DIRECTORY } else { FILE_ATTRIBUTE_NORMAL };
            if e.readonly && !e.dir {
                attrs = FILE_ATTRIBUTE_READONLY;
            }
            let mut flags = CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
            if e.dir {
                // We create a folder's children ourselves, so Windows never asks for them.
                flags |= CF_PLACEHOLDER_CREATE_FLAG_DISABLE_ON_DEMAND_POPULATION;
            }
            CF_PLACEHOLDER_CREATE_INFO {
                RelativeFileName: PCWSTR(names[i].as_ptr()),
                FsMetadata: CF_FS_METADATA {
                    BasicInfo: FILE_BASIC_INFO { CreationTime: time, LastAccessTime: time, LastWriteTime: time, ChangeTime: time, FileAttributes: attrs },
                    FileSize: if e.dir { 0 } else { e.size },
                },
                FileIdentity: ids[i].as_ptr() as *const c_void,
                FileIdentityLength: ids[i].len() as u32,
                Flags: flags,
                Result: Default::default(),
                CreateUsn: 0,
            }
        })
        .collect();
    let dir_w = wide(dir);
    let mut processed = 0u32;
    let call = unsafe { CfCreatePlaceholders(PCWSTR(dir_w.as_ptr()), &mut infos, CF_CREATE_FLAG_NONE, Some(&mut processed)) };
    let mut created = 0;
    let mut existing = 0;
    let mut errors = vec![];
    for (i, info) in infos.iter().enumerate() {
        match info.Result.0 {
            0 => created += 1,
            ERROR_ALREADY_EXISTS_HR => existing += 1,
            code => errors.push(json!({"name": items[i].name, "code": format!("{:#010x}", code as u32)})),
        }
    }
    if let Err(e) = call {
        if errors.is_empty() && created + existing < items.len() {
            return Err(format!("CfCreatePlaceholders: {e}"));
        }
    }
    Ok(json!({"created": created, "existing": existing, "errors": errors}))
}

/// Name of the file system holding `path` ("NTFS", "exFAT", …).
fn file_system(path: &str) -> Result<String, String> {
    let path_w = wide(path);
    let mut volume = [0u16; 512];
    let mut fs = [0u16; 64];
    unsafe {
        GetVolumePathNameW(PCWSTR(path_w.as_ptr()), &mut volume).map_err(|e| format!("GetVolumePathNameW: {e}"))?;
        GetVolumeInformationW(PCWSTR(volume.as_ptr()), None, None, None, None, Some(&mut fs)).map_err(|e| format!("GetVolumeInformationW: {e}"))?;
    }
    let end = fs.iter().position(|&c| c == 0).unwrap_or(fs.len());
    Ok(String::from_utf16_lossy(&fs[..end]))
}

fn sync_root_id(account: &str) -> Result<String, String> {
    let sid = current_user_sid().map_err(|e| format!("SID: {e}"))?;
    // Microsoft's format: provider!SID!account. '!' must not appear inside the parts.
    Ok(format!("AssetVault!{}!{}", sid, account.replace('!', "_")))
}

/// Registers the folder with the shell: it appears in Explorer's navigation pane with cloud icons.
fn register(root: &str, account: &str, name: &str, version: &str, icon: &str, recycle_bin: &str) -> Result<Value, String> {
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    // Placeholders exist only on NTFS (not FAT, exFAT or network drives).
    let fs = file_system(root)?;
    if fs != "NTFS" {
        return Err(format!("not_ntfs: {fs}"));
    }
    let id = sync_root_id(account)?;
    let shell = (|| -> windows::core::Result<()> {
        let folder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(root))?.get()?;
        let info = StorageProviderSyncRootInfo::new()?;
        info.SetId(&HSTRING::from(id.as_str()))?;
        info.SetPath(&folder.cast::<IStorageFolder>()?)?;
        info.SetDisplayNameResource(&HSTRING::from(name))?;
        info.SetIconResource(&HSTRING::from(icon))?;
        info.SetHydrationPolicy(StorageProviderHydrationPolicy::Full)?;
        info.SetHydrationPolicyModifier(StorageProviderHydrationPolicyModifier::AutoDehydrationAllowed)?;
        info.SetPopulationPolicy(StorageProviderPopulationPolicy::AlwaysFull)?;
        // A program writing a file clears its in-sync state, so AssetVault knows to upload it.
        info.SetInSyncPolicy(
            StorageProviderInSyncPolicy::FileLastWriteTime | StorageProviderInSyncPolicy::DirectoryLastWriteTime | StorageProviderInSyncPolicy::PreserveInsyncForSyncEngine,
        )?;
        info.SetHardlinkPolicy(StorageProviderHardlinkPolicy::None)?;
        info.SetShowSiblingsAsGroup(false)?;
        info.SetVersion(&HSTRING::from(version))?;
        info.SetAllowPinning(true)?;
        if !recycle_bin.is_empty() {
            // Explorer then deletes files for real and says they go to this (online) trash.
            info.SetRecycleBinUri(&windows::Foundation::Uri::CreateUri(&HSTRING::from(recycle_bin))?)?;
        }
        let writer = DataWriter::new()?;
        writer.WriteString(&HSTRING::from(account))?;
        info.SetContext(&writer.DetachBuffer()?)?;
        StorageProviderSyncRootManager::Register(&info)
    })();
    match shell {
        Ok(()) => Ok(json!({"id": id, "shell": true})),
        Err(shell_err) => {
            // Without shell integration the folder still works, just without the Explorer entry.
            let root_w = wide(root);
            let name_w = wide(name);
            let version_w = wide(version);
            let identity = id.as_bytes();
            let registration = CF_SYNC_REGISTRATION {
                StructSize: std::mem::size_of::<CF_SYNC_REGISTRATION>() as u32,
                ProviderName: PCWSTR(name_w.as_ptr()),
                ProviderVersion: PCWSTR(version_w.as_ptr()),
                SyncRootIdentity: identity.as_ptr() as *const c_void,
                SyncRootIdentityLength: identity.len() as u32,
                FileIdentity: std::ptr::null(),
                FileIdentityLength: 0,
                ProviderId: windows::core::GUID::from_u128(0x6a1f2c3e_7d4b_4e8a_9c15_a55e7_7a017e1),
            };
            let policies = CF_SYNC_POLICIES {
                StructSize: std::mem::size_of::<CF_SYNC_POLICIES>() as u32,
                Hydration: CF_HYDRATION_POLICY { Primary: CF_HYDRATION_POLICY_FULL, Modifier: CF_HYDRATION_POLICY_MODIFIER_AUTO_DEHYDRATION_ALLOWED },
                Population: CF_POPULATION_POLICY { Primary: CF_POPULATION_POLICY_ALWAYS_FULL, Modifier: CF_POPULATION_POLICY_MODIFIER_NONE },
                InSync: CF_INSYNC_POLICY_TRACK_FILE_LAST_WRITE_TIME | CF_INSYNC_POLICY_TRACK_DIRECTORY_LAST_WRITE_TIME | CF_INSYNC_POLICY_PRESERVE_INSYNC_FOR_SYNC_ENGINE,
                HardLink: CF_HARDLINK_POLICY_NONE,
                PlaceholderManagement: CF_PLACEHOLDER_MANAGEMENT_POLICY_DEFAULT,
            };
            unsafe { CfRegisterSyncRoot(PCWSTR(root_w.as_ptr()), &registration, &policies, CF_REGISTER_FLAG_UPDATE) }
                .map_err(|e| format!("shell: {shell_err}; CfRegisterSyncRoot: {e}"))?;
            Ok(json!({"id": id, "shell": false, "shellError": shell_err.to_string()}))
        }
    }
}

// ---- File state (for uploads) ------------------------------------------------------------

/// Opens a file or folder without reading its data (which would download a placeholder).
fn open_meta(path: &str, access: u32) -> windows::core::Result<HANDLE> {
    let path_w = wide(path);
    unsafe {
        CreateFileW(PCWSTR(path_w.as_ptr()), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None)
    }
}

/// Whether the item exists, is one of our placeholders, is in sync with Drive, and its Drive id.
/// Where each file's data is, from its attributes alone (nothing is downloaded): "cloud" (only on
/// Drive), "local" (downloaded, can be freed), "pinned" (always kept here), "missing".
fn local_states(paths: &[Value]) -> Result<Value, String> {
    let states: Vec<&str> = paths
        .iter()
        .map(|p| {
            let attrs = unsafe { GetFileAttributesW(PCWSTR(wide(p.as_str().unwrap_or_default()).as_ptr())) };
            if attrs == INVALID_FILE_ATTRIBUTES {
                "missing"
            } else if attrs & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS) != 0 {
                "cloud"
            } else if attrs & FILE_ATTRIBUTE_PINNED != 0 {
                "pinned"
            } else {
                "local"
            }
        })
        .collect();
    Ok(json!({"states": states}))
}

fn info(path: &str) -> Result<Value, String> {
    let path_w = wide(path);
    let attrs = unsafe { GetFileAttributesW(PCWSTR(path_w.as_ptr())) };
    if attrs == INVALID_FILE_ATTRIBUTES {
        return Ok(json!({"exists": false}));
    }
    let dir = attrs & FILE_ATTRIBUTE_DIRECTORY != 0;
    let h = open_meta(path, FILE_READ_ATTRIBUTES.0).map_err(|e| format!("{path}: {e}"))?;
    let mut buf = vec![0u64; 512]; // 4 KiB, enough for the identity we store
    let mut returned = 0u32;
    let r = unsafe { CfGetPlaceholderInfo(h, CF_PLACEHOLDER_INFO_STANDARD, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, Some(&mut returned)) };
    unsafe {
        let _ = CloseHandle(h);
    }
    if r.is_err() {
        // A plain file or folder: something a program saved here.
        return Ok(json!({"exists": true, "dir": dir, "placeholder": false, "inSync": false}));
    }
    let info = unsafe { &*(buf.as_ptr() as *const CF_PLACEHOLDER_STANDARD_INFO) };
    let id_bytes = unsafe { std::slice::from_raw_parts(info.FileIdentity.as_ptr(), info.FileIdentityLength as usize) };
    Ok(json!({
        "exists": true,
        "dir": dir,
        "placeholder": true,
        "inSync": info.InSyncState == CF_IN_SYNC_STATE_IN_SYNC,
        "id": String::from_utf8_lossy(id_bytes),
    }))
}

/// Records that the item matches Drive file `id`: turns a plain file into a placeholder, or
/// updates a placeholder's identity, and marks it in sync (Explorer shows it as synced).
fn mark(path: &str, id: &str) -> Result<Value, String> {
    let h = open_meta(path, (WRITE_DAC | FILE_READ_ATTRIBUTES).0).map_err(|e| format!("{path}: {e}"))?;
    let identity = id.as_bytes();
    let mut buf = vec![0u64; 512];
    let is_placeholder = unsafe { CfGetPlaceholderInfo(h, CF_PLACEHOLDER_INFO_STANDARD, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, None) }.is_ok();
    let r = unsafe {
        if is_placeholder {
            CfUpdatePlaceholder(h, None, Some(identity.as_ptr() as *const c_void), identity.len() as u32, None, CF_UPDATE_FLAG_MARK_IN_SYNC, None, None)
        } else {
            CfConvertToPlaceholder(h, Some(identity.as_ptr() as *const c_void), identity.len() as u32, CF_CONVERT_FLAG_MARK_IN_SYNC, None, None)
        }
    };
    unsafe {
        let _ = CloseHandle(h);
    }
    r.map_err(|e| format!("{}: {e}", if is_placeholder { "CfUpdatePlaceholder" } else { "CfConvertToPlaceholder" }))?;
    Ok(json!({"converted": !is_placeholder}))
}

/// Whether a program still has the file open for writing (it is being saved).
fn busy(path: &str) -> Result<Value, String> {
    let path_w = wide(path);
    let r = unsafe { CreateFileW(PCWSTR(path_w.as_ptr()), GENERIC_READ.0, FILE_SHARE_READ, None, OPEN_EXISTING, Default::default(), None) };
    match r {
        Ok(h) => {
            unsafe {
                let _ = CloseHandle(h);
            }
            Ok(json!({"busy": false}))
        }
        Err(e) if e.code() == ERROR_SHARING_VIOLATION.to_hresult() => Ok(json!({"busy": true})),
        Err(e) => Err(format!("{path}: {e}")),
    }
}

// ---- Pin states ("Always keep on this device" / "Free up space") ---------------------------

/// Explorer only flips the pinned/unpinned attributes; the sync engine has to act on them.
fn apply_pin_state(path: &str) {
    let path_w = wide(path);
    let attrs = unsafe { GetFileAttributesW(PCWSTR(path_w.as_ptr())) };
    if attrs == INVALID_FILE_ATTRIBUTES || attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return;
    }
    let offline = attrs & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS) != 0;
    if attrs & FILE_ATTRIBUTE_UNPINNED != 0 && !offline {
        // WRITE_DAC is enough for dehydration and works on read-only files.
        let result = unsafe {
            CreateFileW(PCWSTR(path_w.as_ptr()), (WRITE_DAC | FILE_READ_ATTRIBUTES).0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, Default::default(), None)
        }
        .and_then(|h| {
            let r = unsafe { CfDehydratePlaceholder(h, 0, -1, CF_DEHYDRATE_FLAG_NONE, None) };
            unsafe {
                let _ = CloseHandle(h);
            }
            r
        });
        emit(json!({"event": "dehydrated", "path": path, "ok": result.is_ok(), "error": result.err().map(|e| e.to_string())}));
    } else if attrs & FILE_ATTRIBUTE_PINNED != 0 && offline {
        let path = path.to_string();
        // Hydration asks us (FETCH_DATA) for the data and waits, so it runs on its own thread.
        std::thread::spawn(move || {
            let path_w = wide(&path);
            let result = unsafe {
                CreateFileW(PCWSTR(path_w.as_ptr()), FILE_GENERIC_READ.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, Default::default(), None)
            }
            .and_then(|h| {
                let r = unsafe { CfHydratePlaceholder(h, 0, -1, CF_HYDRATE_FLAG_NONE, None) };
                unsafe {
                    let _ = CloseHandle(h);
                }
                r
            });
            emit(json!({"event": "pinned", "path": path, "ok": result.is_ok(), "error": result.err().map(|e| e.to_string())}));
        });
    }
}

/// Watches attribute changes below the root and applies pin states.
fn watch(root: String) {
    std::thread::spawn(move || {
        let root_w = wide(&root);
        let dir = match unsafe {
            CreateFileW(PCWSTR(root_w.as_ptr()), FILE_LIST_DIRECTORY.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None)
        } {
            Ok(h) => h,
            Err(e) => {
                emit(json!({"event": "error", "message": format!("watch {root}: {e}")}));
                return;
            }
        };
        let mut buf = vec![0u64; 8192]; // 64 KiB, DWORD aligned
        loop {
            let mut returned = 0u32;
            let ok = unsafe {
                ReadDirectoryChangesW(dir, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, true, FILE_NOTIFY_CHANGE_ATTRIBUTES, Some(&mut returned), None, None)
            };
            if ok.is_err() {
                break;
            }
            if returned == 0 {
                continue; // overflow: nothing precise to act on
            }
            let base = buf.as_ptr() as *const u8;
            let mut offset = 0usize;
            loop {
                let info = unsafe { &*(base.add(offset) as *const FILE_NOTIFY_INFORMATION) };
                let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), info.FileNameLength as usize / 2) };
                apply_pin_state(&format!("{}\\{}", root.trim_end_matches('\\'), String::from_utf16_lossy(name)));
                if info.NextEntryOffset == 0 {
                    break;
                }
                offset += info.NextEntryOffset as usize;
            }
        }
        unsafe {
            let _ = CloseHandle(dir);
        }
    });
}

fn connect(root: &str) -> Result<Value, String> {
    let root_w = wide(root);
    let key = unsafe {
        CfConnectSyncRoot(
            PCWSTR(root_w.as_ptr()),
            CALLBACKS.as_ptr(),
            None,
            CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH,
        )
    }
    .map_err(|e| format!("CfConnectSyncRoot: {e}"))?;
    let first = connections().lock().unwrap().insert(root.to_lowercase(), key.0).is_none();
    if first {
        watch(root.to_string());
    }
    Ok(json!({}))
}

fn unregister(root: &str, account: &str) -> Result<Value, String> {
    if let Some(key) = connections().lock().unwrap().remove(&root.to_lowercase()) {
        let _ = unsafe { CfDisconnectSyncRoot(CF_CONNECTION_KEY(key)) };
    }
    let id = sync_root_id(account)?;
    let shell = StorageProviderSyncRootManager::Unregister(&HSTRING::from(id.as_str()));
    let root_w = wide(root);
    let cf = unsafe { CfUnregisterSyncRoot(PCWSTR(root_w.as_ptr())) };
    if shell.is_err() && cf.is_err() {
        return Err(format!("{:?} / {:?}", shell.err(), cf.err()));
    }
    Ok(json!({}))
}

fn roots() -> Result<Value, String> {
    let list: IVectorView<StorageProviderSyncRootInfo> = StorageProviderSyncRootManager::GetCurrentSyncRoots().map_err(|e| e.to_string())?;
    let mut out = vec![];
    for info in list {
        let id = info.Id().map(|s| s.to_string()).unwrap_or_default();
        let path = info.Path().and_then(|p| p.Path()).map(|s| s.to_string()).unwrap_or_default();
        out.push(json!({"id": id, "path": path}));
    }
    Ok(json!({"roots": out}))
}

fn handle(msg: &Value) -> Result<Value, String> {
    let s = |k: &str| msg.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let n = |k: &str| msg.get(k).and_then(Value::as_i64).unwrap_or(0);
    match s("cmd").as_str() {
        "register" => register(&s("root"), &s("account"), &s("name"), &s("version"), &s("icon"), &s("recycleBin")),
        "connect" => connect(&s("root")),
        "create" => {
            let items: Vec<Entry> = serde_json::from_value(msg.get("items").cloned().unwrap_or(json!([]))).map_err(|e| e.to_string())?;
            create(&s("dir"), items)
        }
        "transfer" => transfer(n("req") as u64, &s("file"), n("upto"), msg.get("done").and_then(Value::as_bool).unwrap_or(false)),
        "fail" => fail(n("req") as u64),
        "roots" => roots(),
        "unregister" => unregister(&s("root"), &s("account")),
        "ping" => Ok(json!({"pong": true})),
        "volume" => file_system(&s("path")).map(|fs| json!({"fs": fs})),
        "info" => info(&s("path")),
        "states" => local_states(msg["paths"].as_array().map(Vec::as_slice).unwrap_or(&[])),
        "mark" => mark(&s("path"), &s("id")),
        "busy" => busy(&s("path")),
        other => Err(format!("unknown command {other:?}")),
    }
}

fn main() {
    unsafe {
        let _ = RoInitialize(RO_INIT_MULTITHREADED);
    }
    emit(json!({"event": "ready", "version": env!("CARGO_PKG_VERSION")}));
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                emit(json!({"ok": false, "error": format!("bad json: {e}")}));
                continue;
            }
        };
        let seq = msg.get("seq").cloned().unwrap_or(Value::Null);
        if msg.get("cmd").and_then(Value::as_str) == Some("quit") {
            break;
        }
        match handle(&msg) {
            Ok(mut v) => {
                v["seq"] = seq;
                v["ok"] = json!(true);
                emit(v);
            }
            Err(e) => emit(json!({"seq": seq, "ok": false, "error": e})),
        }
    }
    // Leaving the sync roots registered: placeholders keep working the next time we connect.
    for (_, key) in connections().lock().unwrap().drain() {
        let _ = unsafe { CfDisconnectSyncRoot(CF_CONNECTION_KEY(key)) };
    }
}
