// M06 签名图片异步隔离（补修 P2-01 三态）：代际守卫 + 结构化结果。
// refresh 恒 resolve 结构化结果，调用方按 status 分流：
// - 'ok'     刷新成功，url 为新签名链接；
// - 'stale'  期间切换照片/家庭/账号或组件销毁，旧请求迟到——静默丢弃，不动当前图；
// - 'failed' 刷新失败（fetcher 抛错或返回空），调用方显示占位并给重试入口。
export function createSignedImageGuard() {
  let generation = 0
  return {
    next() { generation += 1; return generation },
    invalidate() { generation += 1 },
    isCurrent(gen) { return gen === generation },
    async refresh(filename, fetcher) {
      const gen = generation
      try {
        const url = await fetcher(filename)
        if (gen !== generation) return { status: 'stale', url: null }
        if (!url) return { status: 'failed', url: null, error: new Error('signed-url-empty') }
        return { status: 'ok', url }
      } catch (error) {
        if (gen !== generation) return { status: 'stale', url: null }
        return { status: 'failed', url: null, error }
      }
    }
  }
}
