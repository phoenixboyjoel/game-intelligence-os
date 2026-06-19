# App icons (placeholder)

`tauri.conf.json` references `icons/icon.ico` and `icons/icon.png`. Real icon
assets are not committed in this scaffold. Before packaging (`pnpm tauri build`),
generate them from a single source image with:

```
pnpm --filter @gios/desktop tauri icon path/to/source-1024.png
```

This populates `icons/` with all platform sizes (`.ico`, `.icns`, `.png`).
Until then `tauri dev` runs fine; only `tauri build` needs the real icons.
