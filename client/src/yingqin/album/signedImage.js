// M06 签名图片异步隔离：代际守卫。切换照片/家庭/账号或销毁后，
// 旧签名请求迟到返回一律丢弃，不得覆盖当前图片。
export function createSignedImageGuard() {
  let generation = 0
  return {
    next() { generation += 1; return generation },
    invalidate() { generation += 1 },
    isCurrent(gen) { return gen === generation },
    async refresh(filename, fetcher) {
      const gen = generation
      const url = await fetcher(filename)
      return gen === generation ? url : null
    }
  }
}
