/**
 * 家庭数据写入守卫（纯函数）
 *
 * 冲突判定：客户端必须携带 baseVersion 才能覆盖已存在的记录。
 * 旧实现的判定是 current && baseVersion && baseVersion !== current.version，
 * 当 baseVersion 缺失时会跳过冲突检测、静默覆盖服务端数据——这使得任何
 * 不带版本的写入都能覆盖他人（或另一家庭）数据。修复后：
 *   - 无已存在记录：允许写入（首次创建）
 *   - 有已存在记录但 baseVersion 缺失：拒绝（视为冲突，要求客户端先拉取）
 *   - baseVersion 与当前版本不一致：拒绝（真正的过期写入）
 *   - baseVersion 一致：允许
 */
export function isStaleWrite(current, baseVersion) {
  if (!current) return false
  if (baseVersion === null || baseVersion === undefined || baseVersion === '') return true
  return baseVersion !== current.version
}

/**
 * 家庭作用域一致性校验（仅作一致性校验，绝不作为授权依据）。
 *
 * 真正的授权永远来自 JWT 对应的用户 membership（req.familyId）。
 * 客户端在发起上传时记录当时的家庭 ID 并随请求提交 expectedFamilyId；
 * 若请求迟到（例如用户已加入新家庭）导致它与服务端当前 membership 不一致，
 * 必须拒绝写入，防止旧家庭数据落入新家庭。
 *
 * 缺失 expectedFamilyId 同样视为不一致（fail-closed）。
 */
export function isFamilyScopeMismatch(actualFamilyId, expectedFamilyId) {
  if (expectedFamilyId === null || expectedFamilyId === undefined || expectedFamilyId === '') return true
  if (actualFamilyId === null || actualFamilyId === undefined || actualFamilyId === '') return true
  return String(actualFamilyId) !== String(expectedFamilyId)
}
