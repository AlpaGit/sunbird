//! `background-image`: a picture of the theme's drawn by GPUI's own image
//! element, added first among a container's children so it lies under them.
//!
//! GPUI fits an image inside its box. [`paint`] widens it to cover the box, as
//! CSS `background-size: cover` does.

use std::{
   cell::Cell,
   fs,
   path::Path,
};

use phoenix_themes::elements::{
   Elements,
   Sheet,
   props::{
      Edges,
      Prop,
   },
};

use super::{
   INTS,
   layout::absolute_word,
   path::Stack,
};
use crate::{
   gpui::{
      self,
      RawAnyElement,
   },
   icons::ThemeImages,
};

/// Each `url()` whose file was read, with the asset path it is served at.
pub type Images = Vec<(String, String)>;

/// The ID of the box the picture fills, which [`paint`] knows it by.
const LAYER: &str = "sunbird-background-image";
/// The largest file read.
const LARGEST: u64 = 32 << 20;

/// The live `&mut App`, and the bounds among `paint_image`'s arguments.
#[cfg(all(x86_desktop, any(windows, target_os = "linux")))]
use crate::{
   elements::gray::bounds,
   redraw::rendering_app as app,
};

#[cfg(not(all(x86_desktop, any(windows, target_os = "linux"))))]
const fn app() -> Option<*mut std::ffi::c_void> {
   None
}

#[cfg(not(all(x86_desktop, any(windows, target_os = "linux"))))]
const fn bounds() -> Option<[usize; 2]> {
   None
}

/// Whether `sheet` gives a container a background image.
pub fn wanted(sheet: &Sheet) -> bool {
   sheet
      .rules
      .iter()
      .any(|rule| rule.props.iter().any(|prop| matches!(prop, Prop::BackgroundImage(_))))
}

/// Reads the pictures `elements` name, those inside the folder of theme
/// `file`, and the bytes to serve at their asset paths.
pub fn read(elements: &Elements, file: &str, home: Option<&Path>) -> (Images, ThemeImages) {
   let images = elements.images();
   if images.is_empty() {
      return Default::default();
   }
   if bounds().is_none() {
      log::warn!("element rules: {file}: background-image is not drawn on this build");
      return Default::default();
   }
   let picture = |url: &str| {
      let path = super::contained(url, file, home).ok_or("no such file in the themes folder")?;
      let size = fs::metadata(&path).map_err(|err| err.to_string())?.len();
      if size > LARGEST {
         return Err(format!("larger than {} MiB", LARGEST >> 20));
      }
      let bytes = fs::read(&path).map_err(|err| err.to_string())?;
      if !known(&bytes) {
         return Err("not a PNG, JPEG or WebP picture".to_owned());
      }
      Ok(bytes)
   };
   images
      .into_iter()
      .filter_map(|url| {
         let bytes = picture(url)
            .inspect_err(|err| log::warn!("element rules: {file}: background-image {url}: {err}"))
            .ok()?;
         let path = crate::icons::image_path(&bytes);
         Some(((url.to_owned(), path.clone()), (path, bytes.into())))
      })
      .unzip()
}

/// Whether `bytes` are a picture in a format read. A GIF is not yet: GPUI keeps
/// every frame of one decoded.
fn known(bytes: &[u8]) -> bool {
   bytes.starts_with(b"\x89PNG\r\n\x1a\n")
      || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
      || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
}

/// What a container's rules say of its background image.
#[derive(Default)]
pub struct Layer {
   url:   Option<String>,
   radii: [u64; 4],
}

impl Layer {
   /// Takes what `props`, of a later rule, set.
   pub fn read(&mut self, props: &[Prop]) {
      for prop in props {
         match prop {
            Prop::BackgroundImage(url) => self.url = Some(url.clone()),
            // GPUI clips to rectangles, so the picture rounds its own corners.
            Prop::Edge(Edges::Radius, corner, len) => {
               if let Some(radius) = absolute_word(*len) {
                  self.radii[usize::from(*corner)] = radius;
               }
            },
            _ => {},
         }
      }
   }

   /// The element, once the picture was read.
   pub fn build(self, images: &Images) -> Option<RawAnyElement> {
      let url = self.url?;
      let (_, path) = images.iter().find(|(named, _)| *named == url)?;
      // The picture too, as a share of a box Discord gave no height is the
      // picture's own unless it is out of the flow.
      let fill = |s: &gpui::Style| {
         s.set(s.at.position, gpui::POSITION_ABSOLUTE);
         s.lengths(&s.at.inset, gpui::gpui_px(0.0));
      };
      let mut layer = gpui::raw_div()?;
      gpui::style_div(&mut layer, |s| {
         fill(s);
         s.set(s.at.overflow_x, gpui::OVERFLOW_HIDDEN);
         s.set(s.at.overflow_y, gpui::OVERFLOW_HIDDEN);
      });
      if !crate::modal::set_div_id(&mut layer, LAYER) {
         return None;
      }
      let mut image = gpui::with_app(app()?, || {
         gpui::image_styled(path, |s| {
            fill(s);
            s.lengths(&s.at.size, gpui::W_FULL);
            for (field, radius) in s.at.corner_radii.into_iter().zip(self.radii) {
               s.length(field, radius);
            }
         })
      })?;
      gpui::push_any(&mut layer, &mut image);
      gpui::div_any(layer)
   }
}

type Bounds = [f32; 4];

thread_local! {
   static COVER: Cell<[Bounds; 2]> = const { Cell::new([[0.0; 4]; 2]) };
}

/// Widens a background image among the arguments of `paint_image` to cover
/// its box.
///
/// # Safety
/// `x` are the arguments of Discord's call of `paint_image`.
pub unsafe fn paint(stack: Stack<'_>, x: &mut [usize; INTS]) {
   let own = stack.len().checked_sub(1).and_then(|last| stack.name(last));
   let Some(at) = bounds().filter(|_| own == Some(LAYER.as_bytes())) else {
      return;
   };
   // SAFETY: the locator checked that these arguments are read as `Bounds`.
   let [shown, all] = at.map(|index| unsafe { (x[index] as *const Bounds).read_unaligned() });
   COVER.with(|cell| {
      cell.set([shown, cover(shown, all)]);
      let first = cell.as_ptr().cast::<Bounds>();
      x[at[0]] = first.expose_provenance();
      x[at[1]] = first.wrapping_add(1).expose_provenance();
   });
}

/// `picture` at the size that covers `within`, centered on it.
fn cover(within: Bounds, picture: Bounds) -> Bounds {
   let [left, top, width, height] = within;
   let [_, _, wide, tall] = picture;
   if wide <= 0.0 || tall <= 0.0 {
      return picture;
   }
   let scale = (width / wide).max(height / tall);
   let (wide, tall) = (wide * scale, tall * scale);
   [
      left + (width - wide) / 2.0,
      top + (height - tall) / 2.0,
      wide,
      tall,
   ]
}

#[cfg(test)]
mod tests {
   use super::cover;

   #[test]
   fn a_picture_covers_its_box_in_its_own_shape() {
      // A 2:1 picture fitted in a square fills its width, then its height.
      let square = [10.0, 20.0, 100.0, 100.0];
      assert_eq!(cover(square, [10.0, 45.0, 100.0, 50.0]), [-40.0, 20.0, 200.0, 100.0]);
      assert_eq!(cover(square, [35.0, 20.0, 50.0, 100.0]), [10.0, -30.0, 100.0, 200.0]);
      assert_eq!(cover(square, square), square);
   }
}
