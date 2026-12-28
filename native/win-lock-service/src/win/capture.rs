//! 截主屏。锁屏界面只在主屏上，主屏的左上角永远是 (0, 0)。
//! DXGI 为主；出错、旋转过的屏幕或拿到全黑时用 GDI。

use super::log;
use crate::logic::image::{shrink, Picture, Screen};
use crate::logic::protocol::StreamOptions;
use std::time::{Duration, Instant};
use windows::core::{Interface, Result};
use windows::Win32::Foundation::{E_FAIL, HMODULE};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
    DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    IDXGIResource, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, HGDIOBJ,
    ROP_CODE, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

/// DXGI 出错后先用 GDI 顶着，隔这么久再试
const DXGI_RETRY: Duration = Duration::from_secs(2);

struct Duplication {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    output: IDXGIOutputDuplication,
    /// 复用 CPU 可读 staging 纹理，避免每帧分配/释放 GPU 资源
    staging: Option<(u32, u32, DXGI_FORMAT, ID3D11Texture2D)>,
}

/// 绑在创建它的线程所在的桌面上，换桌面就要重建
pub struct Camera {
    options: StreamOptions,
    dxgi: Option<Duplication>,
    dxgi_after: Instant,
}

impl Camera {
    pub fn new(options: StreamOptions) -> Self {
        Self {
            options,
            dxgi: None,
            dxgi_after: Instant::now(),
        }
    }

    /// `Ok(None)` 表示画面没变
    pub fn shoot(&mut self) -> Result<Option<Picture>> {
        let limits = (self.options.max_width, self.options.max_height);
        if Instant::now() >= self.dxgi_after {
            match self.duplicate(limits) {
                Ok(None) => return Ok(None),
                Ok(Some(picture)) if !picture.is_black() => return Ok(Some(picture)),
                Ok(Some(black)) => {
                    // 刚建好时可能先给一张黑图；显示器睡着时 GDI 也是黑的，那就发黑的
                    return Ok(Some(gdi(limits).unwrap_or(black)));
                }
                Err(e) => {
                    log(&format!("dxgi failed: {:#x}", e.code().0));
                    self.dxgi = None;
                    self.dxgi_after = Instant::now() + DXGI_RETRY;
                }
            }
        }
        gdi(limits).map(Some)
    }

    fn duplicate(&mut self, limits: (u16, u16)) -> Result<Option<Picture>> {
        let dxgi = match &mut self.dxgi {
            Some(dxgi) => dxgi,
            none => none.insert(Duplication::open()?),
        };
        dxgi.next(limits)
    }
}

impl Duplication {
    fn open() -> Result<Self> {
        let (adapter, output) = primary_output()?;
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
            let (Some(device), Some(context)) = (device, context) else {
                return Err(E_FAIL.into());
            };
            let output = output.DuplicateOutput(&device)?;
            log("capturing with dxgi");
            Ok(Self {
                device,
                context,
                output,
                staging: None,
            })
        }
    }

    fn next(&mut self, limits: (u16, u16)) -> Result<Option<Picture>> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        match unsafe { self.output.AcquireNextFrame(16, &mut info, &mut resource) } {
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            other => other?,
        }
        let picture = resource
            .ok_or_else(|| E_FAIL.into())
            .and_then(|r| self.read(&r, limits));
        let _ = unsafe { self.output.ReleaseFrame() };
        picture.map(Some)
    }

    fn read(&mut self, resource: &IDXGIResource, limits: (u16, u16)) -> Result<Picture> {
        let texture: ID3D11Texture2D = resource.cast()?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
            && desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB
        {
            return Err(E_FAIL.into());
        }
        let needs_new = !matches!(
            &self.staging,
            Some((w, h, fmt, _)) if *w == desc.Width && *h == desc.Height && *fmt == desc.Format
        );
        if needs_new {
            let readable = D3D11_TEXTURE2D_DESC {
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
                ..desc
            };
            let mut created: Option<ID3D11Texture2D> = None;
            unsafe {
                self.device
                    .CreateTexture2D(&readable, None, Some(&mut created))?;
            }
            self.staging = Some((desc.Width, desc.Height, desc.Format, created.ok_or(E_FAIL)?));
        }
        let copy = self.staging.as_ref().ok_or(E_FAIL)?.3.clone();
        unsafe {
            self.context.CopyResource(&copy, &texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let (pitch, height) = (mapped.RowPitch as usize, desc.Height as usize);
            let picture = shrink(
                &Screen {
                    width: desc.Width as usize,
                    height,
                    pitch,
                    bgra: std::slice::from_raw_parts(mapped.pData.cast(), pitch * height),
                },
                limits.0,
                limits.1,
            );
            self.context.Unmap(&copy, 0);
            picture.ok_or_else(|| E_FAIL.into())
        }
    }
}

fn primary_output() -> Result<(IDXGIAdapter1, IDXGIOutput1)> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
        for a in 0.. {
            let Ok(adapter) = factory.EnumAdapters1(a) else {
                break;
            };
            for o in 0.. {
                let Ok(output) = adapter.EnumOutputs(o) else {
                    break;
                };
                let desc = output.GetDesc()?;
                let corner = (desc.DesktopCoordinates.left, desc.DesktopCoordinates.top);
                if !desc.AttachedToDesktop.as_bool() || corner != (0, 0) {
                    continue;
                }
                // 旋转过的屏幕 DXGI 给的是没转的图，交给 GDI
                if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY
                    && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED
                {
                    return Err(E_FAIL.into());
                }
                return Ok((adapter, output.cast()?));
            }
        }
        Err(E_FAIL.into())
    }
}

fn gdi(limits: (u16, u16)) -> Result<Picture> {
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    if width <= 0 || height <= 0 {
        return Err(E_FAIL.into());
    }
    let mut bgra = vec![0u8; width as usize * height as usize * 4];
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err(E_FAIL.into());
        }
        let memory = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let old = SelectObject(memory, HGDIOBJ(bitmap.0));
        let copied = BitBlt(
            memory,
            0,
            0,
            width,
            height,
            Some(screen),
            0,
            0,
            ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0),
        );
        // GetDIBits 要求位图没有被选进 DC
        SelectObject(memory, old);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            },
            ..Default::default()
        };
        let rows = GetDIBits(
            screen,
            bitmap,
            0,
            height as u32,
            Some(bgra.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        copied?;
        if rows != height {
            return Err(E_FAIL.into());
        }
    }
    shrink(
        &Screen {
            width: width as usize,
            height: height as usize,
            pitch: width as usize * 4,
            bgra: &bgra,
        },
        limits.0,
        limits.1,
    )
    .ok_or_else(|| E_FAIL.into())
}
