---
name: app-native-design
description: 为 iOS、Android 或跨平台移动应用适配导航、布局、手势、输入、系统主题与无障碍体验。
---

# 原生平台适配

识别实际技术栈（SwiftUI/UIKit、Compose、Flutter、React Native/Expo 等）、最低系统版本和项目已有适配机制。复用框架的系统控件、安全区域、键盘与导航处理。

需要具体尺寸或新平台能力时查官方 [Apple HIG](https://developer.apple.com/design/human-interface-guidelines/) 或 [Material Design](https://m3.material.io/)，核对版本支持。Liquid Glass、Material 表达性动效等只有在项目和平台支持、且适合产品时采用，不能当成跨平台统一皮肤。

共享业务语义与 Token，平台行为遵循各自约定：返回/返回手势、导航层级、模态关闭、系统选择器、触觉反馈和权限请求。手势操作提供可见替代入口。

验证安全区域、刘海/底部区域、键盘弹出、横竖屏、字体放大、读屏顺序、深色模式及触控目标。平板/折叠屏根据内容与窗口空间调整布局，不只把手机页面等比放大。

用真实模拟器或设备检查平台行为。浏览器预览能验证布局但不能证明原生手势、读屏、触觉或系统权限已通过；缺原生运行条件时列出未验证项并给出复现步骤。
