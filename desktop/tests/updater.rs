// 阶段 8 更新器测试占位：启用 `updater` feature 后应在此补充
// 有效升级、坏签名、断网、降级、取消、长流与安装失败等场景。
//
// 本机无 Rust 工具链，测试需在 Windows 构建机执行：
//   cargo test --locked --manifest-path desktop/Cargo.toml --features updater

#[test]
fn updater_placeholder() {
    // 未启用 feature 时构建不包含更新器，这里只保证测试目标可编译。
    assert!(true);
}
