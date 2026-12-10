# 内置角色模型

## Live2D Cubism 示例模型（Haru / Hiyori / Mao）

Haru、Hiyori、Mao 来自 [Live2D 官方 Cubism SDK for Web 5 R4](https://cubism.live2d.com/sdk-web/bin/CubismSdkForWeb-5-r.4.zip) 的 `Samples/Resources/`，与项目固定的 Cubism Core R4 配套。

- 原始 ZIP SHA-256：`d78904d908bd232b800219e01732e4ea2f0562b5e9f35a2670742a1c16d22942`。
- 只保留模型入口及其引用的 moc3、纹理、物理、姿势、参数、表情和动作文件。
- Haru 的语音文件及 `model3.json` 中对应的 `Sound` 引用已移除；其余保留文件与官方包字节一致。
- [LICENSE.md](LICENSE.md) 是 SDK 原始许可说明。角色素材适用 [Live2D Free Material License](https://www.live2d.com/eula/live2d-free-material-license-agreement_en.html) 及[各模型的使用条款](https://www.live2d.com/en/learn/sample/model-terms/)，不采用本项目 MIT 许可；Hiyori 的角色设计不得修改。

This content uses sample data owned and copyrighted by Live2D Inc.

## 原创 AI 生成 Leaf2D 角色（Leafy）

Leafy 是 VTubeLeaf 原创的 AI 生成开箱即用 Live2D 风格分层网格角色（`.leaf2d.json`）：

- 使用 AI 生成原创立绘并自动拆分为后发双马尾（左右独立）、完整补全额头的面部与颈部、服饰身体、以及带叶片发夹的前发刘海 5 个透明 PNG 部件图层，结合实时三角网格变形、3D 球面转头视差、自动眨眼/眼神追随、动态张嘴口型、腮红效果、弹簧发丝物理以及 6 组表情和 5 组动作，无需 Live2D Cubism 编辑器即可直接用于面捕、虚拟摄像头与 OBS 输出。
- Leafy 的资源与配置文件随 VTubeLeaf 一同采用 [MIT 许可证](../../LICENSE)。

Tauri 将本目录作为 `models/` 资源随应用打包，无需运行时下载。读取角色库时，缺少的内置模型通过现有资源校验和复制流程写入应用数据目录的 `models/builtin-角色名/`；已有目录不覆盖，预览、构图和用户导入模型继续使用现有角色库机制。
