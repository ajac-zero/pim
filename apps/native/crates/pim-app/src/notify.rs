//! Desktop notifications for what happens while the window is not in front: a reply, an approval waiting. The text is
//! only ever generic ("Ada replied"), never what a message or tool call says, so nothing private reaches the
//! notification center or its history. A notification is sent by a small helper process that is never waited for on the UI
//! thread: `osascript` on a Mac, `notify-send` elsewhere when it is installed.

use std::process::{Command, Stdio};
use std::sync::Arc;

/// Shows a notification: its title, then its body.
pub type Notifier = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// A line fit for a notification: one line, no control characters, at most 80 characters.
pub fn clean(text: &str) -> String {
    let line: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= 80 { line } else { format!("{}…", line.chars().take(79).collect::<String>().trim_end()) }
}

/// The arguments the helper is run with. Title and body are passed as arguments, never spliced into a script, so no
/// text can run as code.
pub fn helper_command(title: &str, body: &str) -> Option<(&'static str, Vec<String>)> {
    let (title, body) = (clean(title), clean(body));
    if cfg!(target_os = "macos") {
        Some((
            "osascript",
            vec![
                "-e".into(),
                "on run argv".into(),
                "-e".into(),
                "display notification (item 2 of argv) with title (item 1 of argv)".into(),
                "-e".into(),
                "end run".into(),
                "--".into(),
                title,
                body,
            ],
        ))
    } else {
        Some(("notify-send", vec!["--app-name=Pim".into(), "--".into(), title, body]))
    }
}

/// The notifier the app uses: starts the helper and returns at once; a thread reaps it. A machine without the helper
/// simply shows nothing.
pub fn system_notifier() -> Notifier {
    Arc::new(|title, body| {
        let Some((program, args)) = helper_command(title, body) else { return };
        let Ok(mut child) = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return };
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_one_short_line_and_travels_as_arguments_not_as_script() {
        assert_eq!(clean("Ada\nreplied\t\u{7}now"), "Ada replied now");
        assert_eq!(clean(&"x".repeat(200)).chars().count(), 80);
        let (_, args) = helper_command("Pim", "\" & do shell script \"rm -rf ~\" & \"").unwrap();
        let script: Vec<&String> = args.iter().filter(|a| a.contains("display notification") || a.contains("on run")).collect();
        assert!(script.iter().all(|a| !a.contains("rm -rf")), "the body is never part of the script text");
        assert!(args.last().unwrap().contains("rm -rf"), "it is the last argument, read as data");
    }
}
