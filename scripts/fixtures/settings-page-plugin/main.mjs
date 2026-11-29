// 设置页里的登录按钮经 enso.call 调到这里，回一个固定的登录状态
export async function activate(enso) {
  enso.renderer.handle('status', async () => ({ account: 'verify@example.com', online: true }));
}
