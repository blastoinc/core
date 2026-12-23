"""Optional local display drivers. Browser sessions use a dedicated Chromium context."""

import base64
import io
from urllib.parse import urlsplit


def shortcut(e):
    keys = e.get("keys") or e.get("shortcut") or e["key"]
    return keys.split("+") if isinstance(keys, str) else keys


class Display:
    def __init__(self, desktop):
        self.desktop = desktop
        self.browser = self.page = self.runtime = None
        self.last = None
        self.previous = None
        self.windows = {}

    def close(self):
        if self.runtime:
            self.runtime.stop()

    def select(self, s):
        self.session = s
        self.web = s["mode"] == "browser"
        target = (s["mode"], s["url"], s["app_name"], s["active_window_id"])
        if self.web:
            if not self.page:
                from playwright.sync_api import sync_playwright

                self.runtime = sync_playwright().start()
                self.browser = self.runtime.chromium.launch()
                self.page = self.browser.new_page()
            self.size = (s["viewport_width"], s["viewport_height"])
            if self.page.viewport_size != dict(width=self.size[0], height=self.size[1]):
                self.page.set_viewport_size(
                    dict(width=self.size[0], height=self.size[1])
                )
            if target != self.last and s["url"]:
                if urlsplit(s["url"]).scheme not in ("http", "https"):
                    raise ValueError()
                self.page.goto(s["url"], wait_until="domcontentloaded")
        else:
            if not self.desktop:
                raise PermissionError()
            import pyautogui
            import pywinctl

            self.gui = pyautogui
            self.gui.PAUSE = 0
            self.size = self.gui.size()
            self.windows = {
                str(w.getHandle()): w for w in pywinctl.getAllWindows() if w.title
            }
            if target != self.last and s["mode"] == "app":
                window = self.windows.get(str(s["active_window_id"]))
                if not window and s["app_name"]:
                    window = next(
                        (
                            w
                            for w in self.windows.values()
                            if s["app_name"].lower()
                            in (w.getAppName() + " " + w.title).lower()
                        ),
                        None,
                    )
                if window:
                    window.activate()
        self.last = target

    def changed_windows(self):
        if self.web:
            return None
        snapshot = dict(
            windows=[
                dict(id=k, title=w.title, app_name=w.getAppName())
                for k, w in self.windows.items()
            ],
            active_window_id=next(
                (k for k, w in self.windows.items() if w.isActive), None
            ),
        )
        if snapshot != self.previous:
            self.previous = snapshot
            return snapshot

    def frame(self, s):
        from PIL import Image

        if self.web:
            image = Image.open(
                io.BytesIO(
                    self.page.screenshot(
                        mask=[
                            self.page.locator(
                                "input[type=password], input[autocomplete=one-time-code]"
                            )
                        ]
                    )
                )
            )
        else:
            image = self.gui.screenshot()
        if s["scale"] != 1:
            image = image.resize(
                tuple(max(1, round(v * s["scale"])) for v in image.size)
            )
        buf = io.BytesIO()
        image.convert("RGB").save(buf, "JPEG", quality=s["quality"])
        return dict(
            width=image.width,
            height=image.height,
            frame_data_url="data:image/jpeg;base64,"
            + base64.b64encode(buf.getvalue()).decode(),
        )

    def fill(self, command, values):
        # Never type a credential blindly into the foreground OS window.
        if not self.web:
            return
        origin = urlsplit(command["url"])
        current = urlsplit(self.page.url)
        if origin.scheme != "https" or (current.scheme, current.netloc) != (
            origin.scheme,
            origin.netloc,
        ):
            return
        selectors = dict(
            username="input[autocomplete=username], input[type=email], input[name=username]",
            password="input[type=password]",
            totp="input[autocomplete=one-time-code]",
        )
        for field, value in zip(command["fields"], values, strict=True):
            self.page.evaluate(
                """([origin, selector, value])=>{
          if(location.origin!==origin)return
          const input=document.querySelector(selector)
          if(!input||!input.getClientRects().length)return
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value)
          input.dispatchEvent(new Event('input',{bubbles:true}))
          input.dispatchEvent(new Event('change',{bubbles:true}))
        }""",
                [current.scheme + "://" + current.netloc, selectors[field], value],
            )

    def input(self, e):
        t = e["type"]
        if t == "focus":
            return  # selection is applied from the session snapshot

        def point(prefix=""):
            return tuple(
                min(n - 1, round(e[prefix + k] * n))
                for k, n in zip(("nx", "ny"), self.size)
            )

        button = e.get("button", "left")
        if self.web:
            mouse, key = self.page.mouse, self.page.keyboard
            if "nx" in e:
                mouse.move(*point())
            if t == "drag":
                mouse.down()
                mouse.move(*point("to_"), steps=8)
                mouse.up()
            elif t in ("click", "double_click", "right_click"):
                mouse.click(
                    *point(),
                    button="right" if t == "right_click" else button,
                    click_count=2 if t == "double_click" else 1,
                )
            elif t == "mouse_down":
                mouse.down(button=button)
            elif t == "mouse_up":
                mouse.up(button=button)
            elif t == "scroll":
                mouse.wheel(e.get("dx", 0), e.get("dy", 0))
            elif t == "type_text":
                key.insert_text(e["text"])
            elif t == "key_down":
                key.down(e["key"])
            elif t == "key_up":
                key.up(e["key"])
            elif t == "shortcut":
                key.press(
                    "+".join(
                        {
                            "ctrl": "Control",
                            "cmd": "Meta",
                            "alt": "Alt",
                            "shift": "Shift",
                        }.get(k.lower(), k)
                        for k in shortcut(e)
                    )
                )
        else:
            gui = self.gui
            if "nx" in e:
                gui.moveTo(*point())
            if t == "drag":
                gui.dragTo(*point("to_"), duration=0.2)
            elif t in ("click", "double_click", "right_click"):
                gui.click(
                    button="right" if t == "right_click" else button,
                    clicks=2 if t == "double_click" else 1,
                )
            elif t == "mouse_down":
                gui.mouseDown(button=button)
            elif t == "mouse_up":
                gui.mouseUp(button=button)
            elif t == "scroll":
                if e.get("dx"):
                    gui.hscroll(round(e["dx"]))
                if e.get("dy"):
                    gui.scroll(-round(e["dy"]))
            elif t == "type_text":
                gui.write(e["text"])
            elif t == "key_down":
                gui.keyDown(e["key"].lower())
            elif t == "key_up":
                gui.keyUp(e["key"].lower())
            elif t == "shortcut":
                gui.hotkey(*(k.lower() for k in shortcut(e)))
