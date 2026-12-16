import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** @type {import('next').NextConfig} */
const nextConfig = {
  turbopack: {
    // demo フォルダだけを読む（直下にも package-lock.json があり、Next が親フォルダを根と誤認するため）
    root: path.dirname(fileURLToPath(import.meta.url)),
  },
}

export default nextConfig
