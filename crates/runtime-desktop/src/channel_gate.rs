//! Keeps Sunbird's update channel and Discord's build together.
//!
//! Turning the Updater tab's Prerelease Channel switch on first reads
//! prerelease's `discord.json` (`discord_pins::fetch_for`). When the installed
//! Discord is older than its pin, the channel stays where it is until that
//! build is downloaded, checked and staged (`discord_update`), so the restart
//! installs Discord and the prerelease loader together: on Windows and Linux
//! Sunbird offers the download, on macOS Discord's own updater has to. Going
//! back to Stable always works and never downgrades Discord.

use std::{
   sync::{
      Mutex,
      MutexGuard,
      PoisonError,
   },
   thread,
};

use phoenix_runtime::update::Channel;

use crate::discord_pins::{
   self,
   Pin,
   Pins,
   parts,
};

/// The tag of the switch's OS notification, whose presses
/// `discord_prompt` routes here.
pub const TAG: &str = "channel-gate";
const DOWNLOAD: &str = "download";
const CANCEL: &str = "cancel";
const INSTALL_DISCORD: &str = "curl -fsSL https://assets.sunbird.tools/plugins/install-discord.sh \
                               | sh -s -- --channel prerelease";

/// How this Discord gets the build a channel needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Updater {
   /// Sunbird downloads and stages it for the launcher (Windows, and Linux
   /// in a folder `scripts/install-discord.sh` made).
   Sunbird,
   /// Linux outside such a folder, like an `AppImage`, which can't be
   /// replaced in place.
   Unmanaged,
   /// Discord's own updater (macOS).
   #[cfg_attr(
      not(any(target_os = "macos", test)),
      expect(dead_code, reason = "only macOS leaves Discord to its own updater")
   )]
   Discord,
}

/// What turning the switch to a channel does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
   /// Switch on the next start.
   Switch,
   /// Switch, though the channel is tested with an older Discord than the
   /// installed one, which is never downgraded.
   SwitchUntested { pin: String },
   /// Switch: the channel's build is staged already, and the restart
   /// installs it.
   SwitchStaged { pin: String },
   /// Download the channel's build first, and switch once it is staged.
   Download(Pin),
   /// Stay, saying why.
   Refuse(String),
}

/// Whether to switch to `target` with `installed` Discord, given `target`'s
/// pins. Stable is the way back from a prerelease that misbehaves, so it is
/// never refused, even offline.
pub fn decide(
   target: Channel,
   installed: Option<&str>,
   pins: Result<&Pins, &str>,
   updater: Updater,
   staged: impl Fn(&str) -> bool,
) -> Verdict {
   let label = target.label();
   let pins = match (target, pins) {
      (Channel::Stable, Err(_)) => return Verdict::Switch,
      (Channel::Prerelease, Err(err)) => {
         return Verdict::Refuse(format!(
            "Couldn't check which Discord build {label} needs ({err}). Sunbird stays on Stable; \
             try again when you're online."
         ));
      },
      (_, Ok(pins)) => pins,
   };
   let Some(pin) = &pins.pin else {
      return Verdict::Switch;
   };
   let Some(pinned) = parts(&pin.version) else {
      return match target {
         Channel::Stable => Verdict::Switch,
         Channel::Prerelease => {
            Verdict::Refuse(format!("{label}'s discord.json has no valid Discord version."))
         },
      };
   };
   let installed_parts = installed.and_then(parts);
   if target == Channel::Stable {
      return match installed_parts {
         Some(installed) if installed > pinned => {
            Verdict::SwitchUntested {
               pin: pin.version.clone(),
            }
         },
         _ => Verdict::Switch,
      };
   }
   let Some(installed_parts) = installed_parts else {
      return Verdict::Refuse(format!(
         "Sunbird can't read which Discord build is installed, so it can't check it against \
          Discord {}, which {label} needs.",
         pin.version
      ));
   };
   if installed_parts >= pinned {
      return Verdict::Switch;
   }
   if updater == Updater::Sunbird && staged(&pin.version) {
      return Verdict::SwitchStaged {
         pin: pin.version.clone(),
      };
   }
   match updater {
      Updater::Sunbird => Verdict::Download(pin.clone()),
      Updater::Unmanaged | Updater::Discord => {
         Verdict::Refuse(update_first(updater, &pin.version))
      },
   }
}

/// Why a Discord Sunbird can't download has to be updated by hand first.
fn update_first(updater: Updater, version: &str) -> String {
   match updater {
      Updater::Unmanaged => {
         format!(
            "Prerelease needs Discord {version}, and Sunbird can only update a Discord that \
             install-discord.sh installed. Update this one to {version} first, or install it \
             with `{INSTALL_DISCORD}`."
         )
      },
      Updater::Discord | Updater::Sunbird => {
         format!(
            "Prerelease needs Discord {version}. Update Discord to {version} or newer first \
             (Discord's own updater does), then turn this on again."
         )
      },
   }
}

fn updater() -> Updater {
   #[cfg(any(windows, target_os = "linux"))]
   let updater = if crate::discord_update::can_download() {
      Updater::Sunbird
   } else {
      Updater::Unmanaged
   };
   #[cfg(not(any(windows, target_os = "linux")))]
   let updater = Updater::Discord;
   updater
}

fn is_staged(version: &str) -> bool {
   #[cfg(any(windows, target_os = "linux"))]
   let staged = crate::discord_update::is_staged(version);
   #[cfg(not(any(windows, target_os = "linux")))]
   let staged = {
      let _ = version;
      false
   };
   staged
}

/// Removes a staged build the channel switched away from needed.
fn discard_staged() {
   #[cfg(any(windows, target_os = "linux"))]
   crate::discord_update::discard_staged();
}

/// Where the switch is, for the Updater tab.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Gate {
   #[default]
   Idle,
   /// Reading prerelease's pins.
   Checking,
   /// Prerelease needs this build: Download or Cancel.
   Offer(Pin),
   /// Downloading it, as `discord_update`'s state shows.
   Staging(Pin),
   /// The switch didn't happen, and why.
   Refused(String),
   /// The switch happened, with this to know about it.
   Note(String),
}

impl Gate {
   /// Whether a switch to prerelease is waiting on the user or a download.
   #[must_use]
   pub const fn pending(&self) -> bool {
      matches!(self, Self::Checking | Self::Offer(_) | Self::Staging(_))
   }
}

/// The gate and a count bumped on every change from the user, so a check
/// that finishes after a cancel is dropped.
static GATE: Mutex<(u64, Gate)> = Mutex::new((0, Gate::Idle));

fn lock() -> MutexGuard<'static, (u64, Gate)> {
   GATE.lock().unwrap_or_else(PoisonError::into_inner)
}

#[must_use]
pub fn gate() -> Gate {
   lock().1.clone()
}

/// Starts a new step, which outdates any check still running.
fn start(gate: Gate) -> u64 {
   let generation = {
      let mut state = lock();
      state.0 += 1;
      state.1 = gate;
      state.0
   };
   phoenix_runtime::refresh_settings();
   generation
}

/// Moves `generation`'s step on, unless the user started another since.
fn advance(generation: u64, gate: Gate) -> bool {
   {
      let mut state = lock();
      if state.0 != generation {
         return false;
      }
      state.1 = gate;
   }
   phoenix_runtime::refresh_settings();
   true
}

/// The switch was turned to `target`.
pub fn request(target: Channel) {
   let chosen = crate::config::load().channel;
   if target == Channel::Stable {
      if gate().pending() {
         cancel();
         return;
      }
      if chosen == Channel::Stable {
         return;
      }
      let generation = start(Gate::Idle);
      thread::spawn(move || back_to_stable(generation));
      return;
   }
   if chosen == target {
      return;
   }
   #[cfg(any(windows, target_os = "linux"))]
   if crate::discord_update::busy() {
      start(Gate::Refused(
         "A Discord download is running. Turn this on again once it's done.".to_owned(),
      ));
      return;
   }
   let generation = start(Gate::Checking);
   thread::spawn(move || {
      let pins = discord_pins::fetch_for(target);
      let installed = crate::discord_version::installed();
      let verdict = decide(
         target,
         installed.as_deref(),
         pins.as_ref().map_err(String::as_str),
         updater(),
         is_staged,
      );
      log::info!(
         "update channel: {} with Discord {}: {verdict:?}",
         target.name(),
         installed.as_deref().unwrap_or("?")
      );
      apply(generation, target, verdict);
   });
}

fn apply(generation: u64, target: Channel, verdict: Verdict) {
   if lock().0 != generation {
      return;
   }
   match verdict {
      Verdict::Switch => {
         let gate = crate::config::save_channel(target)
            .map_or_else(|err| Gate::Refused(not_saved(&err)), |()| Gate::Idle);
         advance(generation, gate);
      },
      Verdict::SwitchStaged { pin } => {
         let gate = crate::config::save_channel(target).map_or_else(
            |err| Gate::Refused(not_saved(&err)),
            |()| Gate::Note(format!("Discord {pin} is downloaded. Restart Discord to install it.")),
         );
         advance(generation, gate);
      },
      Verdict::SwitchUntested { pin } => {
         let gate = crate::config::save_channel(target).map_or_else(
            |err| Gate::Refused(not_saved(&err)),
            |()| Gate::Note(untested_stable(&pin)),
         );
         advance(generation, gate);
      },
      Verdict::Download(pin) => {
         let (title, body) = offer_text(&pin);
         if advance(generation, Gate::Offer(pin)) {
            ask_download(&title, &body);
         }
      },
      Verdict::Refuse(why) => {
         advance(generation, Gate::Refused(why));
      },
   }
}

fn not_saved(err: &str) -> String {
   format!("Couldn't save the channel: {err}")
}

fn untested_stable(pin: &str) -> String {
   let installed = crate::discord_version::installed().unwrap_or_else(|| "?".to_owned());
   format!(
      "Stable is tested with Discord {pin}, older than the installed {installed}, so some \
       features may be off until Stable catches up. Sunbird never downgrades Discord."
   )
}

/// The Updater's and the notification's lines for a download prerelease
/// needs.
#[must_use]
pub fn offer_text(pin: &Pin) -> (String, String) {
   let installed = crate::discord_version::installed().unwrap_or_else(|| "?".to_owned());
   (
      format!("Prerelease needs Discord {} ({:.0} MB)", pin.version, pin.mb()),
      format!(
         "Discord {installed} is installed. Sunbird stays on Stable until Discord {} is \
          downloaded and checked, and the next restart installs both.",
         pin.version
      ),
   )
}

#[cfg(any(windows, target_os = "linux"))]
fn ask_download(title: &str, body: &str) {
   let title = title.to_owned();
   let body = body.to_owned();
   // Showing one can wait on the OS.
   thread::spawn(move || {
      let _ = phoenix_ui_desktop::ask(&phoenix_ui_desktop::Ask {
         tag:     TAG,
         title:   &title,
         body:    &body,
         buttons: &[(DOWNLOAD, "Download"), (CANCEL, "Cancel")],
      });
   });
}

#[cfg(not(any(windows, target_os = "linux")))]
const fn ask_download(_title: &str, _body: &str) {}

/// A press on the switch's OS notification.
pub fn pressed(button: &str) {
   match button {
      DOWNLOAD => {
         #[cfg(any(windows, target_os = "linux"))]
         if matches!(gate(), Gate::Offer(_)) {
            crate::discord_prompt::follow();
         }
         download();
      },
      CANCEL => cancel(),
      _ => {},
   }
}

/// Downloads the build the switch offered.
pub fn download() {
   let (generation, Gate::Offer(pin)) = ({
      let state = lock();
      (state.0, state.1.clone())
   }) else {
      return;
   };
   #[cfg(any(windows, target_os = "linux"))]
   {
      advance(generation, Gate::Staging(pin.clone()));
      let distro = crate::discord_update::Distro::pinned(pin, Some(Channel::Prerelease));
      if !crate::discord_update::download_distro(distro) {
         advance(
            generation,
            Gate::Refused("A Discord download is running. Try again once it's done.".to_owned()),
         );
      }
   }
   #[cfg(not(any(windows, target_os = "linux")))]
   let _ = (generation, pin);
}

/// Stops a switch to prerelease before it happens. A download stops at its
/// next chunk and reports back through [`staged`].
pub fn cancel() {
   match gate() {
      #[cfg(any(windows, target_os = "linux"))]
      Gate::Staging(_) => crate::discord_update::cancel(),
      Gate::Checking | Gate::Offer(_) | Gate::Refused(_) | Gate::Note(_) => {
         start(Gate::Idle);
      },
      _ => {},
   }
}

/// How the download for a switch to `channel` ended. Runs on its thread,
/// before `discord_update` shows the outcome.
pub fn staged(channel: Channel, version: &str, result: &Result<(), String>, canceled: bool) {
   let generation = lock().0;
   let gate = match result {
      Ok(()) => {
         match crate::config::save_channel(channel) {
            Ok(()) => {
               Gate::Note(format!(
                  "Discord {version} is downloaded. Restart Discord to install it with Sunbird {}.",
                  channel.label()
               ))
            },
            Err(err) => {
               // Installing it without the channel would put the stable
               // loader on a build it isn't tested with.
               discard_staged();
               Gate::Refused(format!("{} The download was removed.", not_saved(&err)))
            },
         }
      },
      Err(_) if canceled => Gate::Idle,
      Err(err) => {
         Gate::Refused(format!(
            "Discord {version} didn't download: {err}. Sunbird stays on Stable."
         ))
      },
   };
   advance(generation, gate);
}

/// Saves stable, then removes a build staged for prerelease and says when
/// stable's pin is older than the installed Discord.
fn back_to_stable(generation: u64) {
   if let Err(err) = crate::config::save_channel(Channel::Stable) {
      advance(generation, Gate::Refused(not_saved(&err)));
      return;
   }
   discard_staged();
   let pins = discord_pins::fetch_for(Channel::Stable);
   let installed = crate::discord_version::installed();
   let verdict = decide(
      Channel::Stable,
      installed.as_deref(),
      pins.as_ref().map_err(String::as_str),
      updater(),
      is_staged,
   );
   let gate = match verdict {
      Verdict::SwitchUntested { pin } => Gate::Note(untested_stable(&pin)),
      _ => Gate::Idle,
   };
   advance(generation, gate);
}

#[cfg(test)]
mod tests {
   use super::*;

   fn pins(version: &str) -> Pins {
      Pins {
         pin:       Some(Pin {
            version:  version.to_owned(),
            url:      "u".to_owned(),
            sha256:   "s".to_owned(),
            size:     230 << 20,
            previous: Some(discord_pins::Previous {
               version: "0.1.0.2498".to_owned(),
            }),
         }),
         supported: None,
      }
   }

   fn to_prerelease(installed: Option<&str>, pins: Result<&Pins, &str>, updater: Updater) -> Verdict {
      decide(Channel::Prerelease, installed, pins, updater, |_| false)
   }

   #[test]
   fn prerelease_waits_for_an_older_discord() {
      let pins = pins("2.0.100825");
      let older = to_prerelease(Some("0.1.0.2498"), Ok(&pins), Updater::Sunbird);
      assert_eq!(older, Verdict::Download(pins.pin.clone().unwrap()));
      assert_eq!(
         to_prerelease(Some("2.0.100825"), Ok(&pins), Updater::Sunbird),
         Verdict::Switch
      );
      assert_eq!(
         to_prerelease(Some("2.0.100900"), Ok(&pins), Updater::Sunbird),
         Verdict::Switch
      );
      // Staged by an earlier switch or the Updater row: the restart installs it.
      assert_eq!(
         decide(
            Channel::Prerelease,
            Some("0.1.0.2498"),
            Ok(&pins),
            Updater::Sunbird,
            |version| version == "2.0.100825"
         ),
         Verdict::SwitchStaged {
            pin: "2.0.100825".to_owned(),
         }
      );
   }

   #[test]
   fn prerelease_refuses_what_it_cant_check_or_download() {
      let pins = pins("2.0.100825");
      assert!(matches!(
         to_prerelease(Some("0.1.0.2498"), Err("HTTP 404"), Updater::Sunbird),
         Verdict::Refuse(why) if why.contains("HTTP 404")
      ));
      assert!(matches!(
         to_prerelease(Some("0.1.0.2498"), Ok(&pins), Updater::Discord),
         Verdict::Refuse(why) if why.contains("Update Discord to 2.0.100825")
      ));
      assert!(matches!(
         to_prerelease(Some("0.1.0.2498"), Ok(&pins), Updater::Unmanaged),
         Verdict::Refuse(why) if why.contains("--channel prerelease")
      ));
      // macOS that is already current switches.
      assert_eq!(
         to_prerelease(Some("2.0.100825"), Ok(&pins), Updater::Discord),
         Verdict::Switch
      );
      assert!(matches!(
         to_prerelease(None, Ok(&pins), Updater::Sunbird),
         Verdict::Refuse(_)
      ));
      assert!(matches!(
         to_prerelease(Some("0.1.0.2498"), Ok(&self::pins("2.0.x")), Updater::Sunbird),
         Verdict::Refuse(_)
      ));
      // Nothing pinned for this OS: nothing to wait for.
      assert_eq!(
         to_prerelease(Some("0.1.0.2498"), Ok(&Pins::default()), Updater::Sunbird),
         Verdict::Switch
      );
   }

   #[test]
   fn stable_never_refuses_or_downgrades() {
      let pins = pins("0.1.0.2498");
      let to_stable = |installed, pins, updater| {
         decide(Channel::Stable, installed, pins, updater, |_| false)
      };
      assert_eq!(
         to_stable(Some("2.0.100825"), Ok(&pins), Updater::Sunbird),
         Verdict::SwitchUntested {
            pin: "0.1.0.2498".to_owned(),
         }
      );
      assert_eq!(
         to_stable(Some("0.1.0.2498"), Ok(&pins), Updater::Discord),
         Verdict::Switch
      );
      // Older than stable's pin: the Updater row offers it after the restart.
      assert_eq!(
         to_stable(Some("0.1.0.2383"), Ok(&pins), Updater::Sunbird),
         Verdict::Switch
      );
      assert_eq!(
         to_stable(Some("2.0.100825"), Err("offline"), Updater::Sunbird),
         Verdict::Switch
      );
      assert_eq!(to_stable(None, Ok(&pins), Updater::Unmanaged), Verdict::Switch);
   }
}
