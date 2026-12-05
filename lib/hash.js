// 纯 JS 哈希与基础工具模块（不依赖 Node 内置 API，完整兼容 Magpie moejs 沙箱）

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

function rotateRight(value, bits) {
  return (value >>> bits) | (value << (32 - bits))
}

/**
 * 将字符串编码为 UTF-8 字节数组，避免依赖宿主 TextEncoder。
 */
export function utf8Bytes(input) {
  const str = typeof input === "string" ? input : String(input ?? "")
  const bytes = []
  for (let idx = 0; idx < str.length; idx++) {
    let code = str.charCodeAt(idx)
    if (code >= 0xd800 && code <= 0xdbff && idx + 1 < str.length) {
      const low = str.charCodeAt(idx + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
        idx++
      }
    }
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return bytes
}

/**
 * 计算字符串的 UTF-8 字节长度。
 */
export function utf8ByteLength(input) {
  const str = typeof input === "string" ? input : String(input ?? "")
  let total = 0
  for (let idx = 0; idx < str.length; idx++) {
    const code = str.charCodeAt(idx)
    if (code >= 0xd800 && code <= 0xdbff && idx + 1 < str.length) {
      const low = str.charCodeAt(idx + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        total += 4
        idx++
        continue
      }
    }
    if (code < 0x80) total += 1
    else if (code < 0x800) total += 2
    else total += 3
  }
  return total
}

/**
 * 计算纯 JS SHA-256 十六进制摘要。
 */
export function sha256hex(input) {
  const bytes = utf8Bytes(input)
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000)
  const bitLenLo = (bytes.length * 8) >>> 0
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  bytes.push(
    (bitLenHi >>> 24) & 0xff,
    (bitLenHi >>> 16) & 0xff,
    (bitLenHi >>> 8) & 0xff,
    bitLenHi & 0xff,
    (bitLenLo >>> 24) & 0xff,
    (bitLenLo >>> 16) & 0xff,
    (bitLenLo >>> 8) & 0xff,
    bitLenLo & 0xff,
  )

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const words = new Array(64)

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let wordIdx = 0; wordIdx < 16; wordIdx++) {
      words[wordIdx] =
        (bytes[offset + wordIdx * 4] << 24) |
        (bytes[offset + wordIdx * 4 + 1] << 16) |
        (bytes[offset + wordIdx * 4 + 2] << 8) |
        bytes[offset + wordIdx * 4 + 3]
    }
    for (let wordIdx = 16; wordIdx < 64; wordIdx++) {
      const sigma0 =
        rotateRight(words[wordIdx - 15], 7) ^
        rotateRight(words[wordIdx - 15], 18) ^
        (words[wordIdx - 15] >>> 3)
      const sigma1 =
        rotateRight(words[wordIdx - 2], 17) ^
        rotateRight(words[wordIdx - 2], 19) ^
        (words[wordIdx - 2] >>> 10)
      words[wordIdx] = (words[wordIdx - 16] + sigma0 + words[wordIdx - 7] + sigma1) | 0
    }

    let regA = h0
    let regB = h1
    let regC = h2
    let regD = h3
    let regE = h4
    let regF = h5
    let regG = h6
    let regH = h7

    for (let round = 0; round < 64; round++) {
      const bigSigma1 = rotateRight(regE, 6) ^ rotateRight(regE, 11) ^ rotateRight(regE, 25)
      const choice = (regE & regF) ^ (~regE & regG)
      const temp1 = (regH + bigSigma1 + choice + SHA256_K[round] + words[round]) | 0
      const bigSigma0 = rotateRight(regA, 2) ^ rotateRight(regA, 13) ^ rotateRight(regA, 22)
      const majority = (regA & regB) ^ (regA & regC) ^ (regB & regC)
      const temp2 = (bigSigma0 + majority) | 0

      regH = regG
      regG = regF
      regF = regE
      regE = (regD + temp1) | 0
      regD = regC
      regC = regB
      regB = regA
      regA = (temp1 + temp2) | 0
    }

    h0 = (h0 + regA) | 0
    h1 = (h1 + regB) | 0
    h2 = (h2 + regC) | 0
    h3 = (h3 + regD) | 0
    h4 = (h4 + regE) | 0
    h5 = (h5 + regF) | 0
    h6 = (h6 + regG) | 0
    h7 = (h7 + regH) | 0
  }

  const digestWords = [h0, h1, h2, h3, h4, h5, h6, h7]
  let hex = ""
  for (let idx = 0; idx < digestWords.length; idx++) {
    hex += (digestWords[idx] >>> 0).toString(16).padStart(8, "0")
  }
  return hex
}

export function shortHash(input, length = 8) {
  const safeLen = Math.max(4, Math.min(64, length | 0))
  return sha256hex(input).slice(0, safeLen)
}

export function hasOwn(target, key) {
  return target !== null && target !== undefined && Object.prototype.hasOwnProperty.call(target, key)
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * 安全的 JSON 深拷贝，确保在多渠道重试时绝不原地污染入参。
 */
export function cloneJson(value) {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    const out = new Array(value.length)
    for (let idx = 0; idx < value.length; idx++) out[idx] = cloneJson(value[idx])
    return out
  }
  const out = {}
  const keys = Object.keys(value)
  for (let idx = 0; idx < keys.length; idx++) {
    const key = keys[idx]
    out[key] = cloneJson(value[key])
  }
  return out
}

/**
 * 浅拷贝顶层普通对象并跳过指定字段（用于重建 input/messages 时避免整包深拷贝废弃数组）。
 */
export function shallowCloneWithout(source, omitKey) {
  if (!isPlainObject(source)) return source
  const out = {}
  const keys = Object.keys(source)
  for (let idx = 0; idx < keys.length; idx++) {
    const key = keys[idx]
    if (key === omitKey) continue
    out[key] = source[key]
  }
  return out
}

export function safeJsonStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
