<p align="center">
  <img src="docs/brand/logo-mark-256.png" width="92" alt="AiDB Studio" />
</p>

<h1 align="center">AiDB Studio</h1>

<p align="center"><strong>Hoàn thành kiểm tra sức khỏe cơ sở dữ liệu trong 10 phút và tạo kế hoạch sửa chữa.</strong></p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.es.md">Español</a> ·
  <a href="./README.pt-BR.md">Português (BR)</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.ar.md">العربية</a> ·
  <a href="./README.hi.md">हिन्दी</a> ·
  <a href="./README.id.md">Bahasa Indonesia</a> ·
  <strong>Tiếng Việt</strong> ·
  <a href="./README.th.md">ไทย</a> ·
  <a href="./README.tr.md">Türkçe</a> ·
  <a href="./README.nl.md">Nederlands</a> ·
  <a href="./README.pl.md">Polski</a> ·
  <a href="./README.uk.md">Українська</a>
</p>

AiDB Studio lấy tác nhân làm cửa ngõ chính: kết nối, lược đồ, SQL, dữ liệu, bảng điều khiển, báo cáo và kiểm toán dùng chung một ngữ cảnh thực thi. Có 41 hệ quản trị cơ sở dữ liệu, 14 mô-đun năng suất và 55 công cụ cho tác nhân; mọi thao tác của tác nhân đều hiển thị, điều khiển được và kiểm toán được.

<p align="center">
  <img src="docs/screenshots/showcase/agent-workflow.gif" width="420" alt="AiDB Studio Agent" />
</p>

## Bộ cài

| Hệ điều hành | Kiến trúc | Tệp |
|---|---|---|
| Windows | x64 | `AiDB-Studio-<version>-x64-setup.exe` (NSIS) |
| Windows | arm64 | `AiDB-Studio-<version>-arm64-setup.exe` (NSIS) |
| macOS | Apple Silicon | `AiDB-Studio-<version>-arm64.dmg` |
| macOS | Intel | `AiDB-Studio-<version>-x64.dmg` |
| Linux | x64 | `AiDB-Studio-<version>-x86_64.AppImage` / `-amd64.deb` / `-x86_64.rpm` |
| Linux | arm64 | `AiDB-Studio-<version>-arm64.AppImage` / `-arm64.deb` / `-aarch64.rpm` |

Trên Windows on ARM, bộ cài x64 chạy qua giả lập hệ thống. Trên Linux, deb / rpm cài bằng trình quản lý gói, còn AppImage cần FUSE 2 (hoặc `--appimage-extract-and-run`).

## Tài liệu

- [English](./README.md) — tài liệu đầy đủ
- [简体中文](./README.zh-CN.md) — tài liệu đầy đủ
- [docs/](./docs) — kiến trúc, đặc tả tính năng, UI/UX, thiết kế tác nhân
- [Releases](https://github.com/keiskeies/ai-db/releases) — Bộ cài

> Trang này chỉ là tóm tắt. Tài liệu đầy đủ có bằng tiếng Anh và tiếng Trung giản thể.

## Giấy phép

[MIT](./LICENSE)
