import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    player: 'src/player.ts',
    codec: 'src/codec.ts',
    svg: 'src/svg.ts',
    engine: 'src/engine.ts'
  },
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: true,
  external: ['mp4-muxer'],
  loader: {
    '.png': 'dataurl'
  }
})
