import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaptopPairingError, LaptopPairingStore } from './LaptopPairingStore.js'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

function statusOf(run: () => unknown): number | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof LaptopPairingError ? error.status : -1
  }
  return undefined
}

describe('LaptopPairingStore protección frente a git', () => {
  const folders: string[] = []
  const tempFolder = (): string => {
    const folder = mkdtempSync(join(tmpdir(), 'laptop-pairing-git-'))
    folders.push(folder)
    return folder
  }
  afterEach(() => {
    for (const folder of folders.splice(0)) {
      try {
        rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch { /* carpeta temporal: el sistema la limpiará más tarde */ }
    }
  })

  test('crea un .gitignore que ignora todo y lo conserva al reabrir el almacén', () => {
    const dir = tempFolder()
    const first = new LaptopPairingStore(dir)
    first.redeem(first.createPairingCode().code, 'Laptop')
    const reopened = new LaptopPairingStore(dir)
    expect(reopened.list()).toHaveLength(1)
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n')
  })

  test('respeta sin modificar un .gitignore existente que ya ignora todo', () => {
    const dir = tempFolder()
    writeFileSync(join(dir, '.gitignore'), '# propio\r\n*\r\n')
    const store = new LaptopPairingStore(dir)
    store.redeem(store.createPairingCode().code, 'Laptop')
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('# propio\r\n*\r\n')
  })

  test('se niega a arrancar si un .gitignore existente no ignora todo y no guarda nada', () => {
    const dir = tempFolder()
    writeFileSync(join(dir, '.gitignore'), '*.log\n')
    expect(() => new LaptopPairingStore(dir)).toThrow('git could version the pairing data')
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*.log\n')
    expect(existsSync(join(dir, 'laptop-pairings.json'))).toBe(false)
  })

  test('si el .gitignore deja de ignorar todo, el siguiente guardado falla sin emitir token y se recupera al corregirlo', () => {
    const dir = tempFolder()
    const store = new LaptopPairingStore(dir)
    const { code } = store.createPairingCode()
    writeFileSync(join(dir, '.gitignore'), '*.log\n')
    expect(() => store.redeem(code, 'Laptop')).toThrow('git could version the pairing data')
    expect(store.list()).toHaveLength(0)
    writeFileSync(join(dir, '.gitignore'), '*\n')
    expect(store.redeem(code, 'Laptop').token.length).toBeGreaterThan(20)
  })

  test('si la carpeta se borra y se recrea con el servidor en marcha, el siguiente guardado la protege de nuevo', () => {
    const dir = tempFolder()
    const store = new LaptopPairingStore(dir)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    expect(existsSync(join(dir, '.gitignore'))).toBe(false)
    store.createPairingCode()
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n')
    expect(existsSync(join(dir, 'laptop-pairings.json'))).toBe(true)
  })

  const hasGit = spawnSync('git', ['--version']).status === 0
  test.skipIf(!hasGit)('git ignora de verdad la carpeta con los hashes, comprobado en un repositorio temporal', () => {
    const root = tempFolder()
    const repo = join(root, 'repo')
    mkdirSync(repo)
    const noGlobalRules = join(root, 'sin-reglas-globales')
    writeFileSync(noGlobalRules, '')
    // Las variables GIT_* heredadas (por ejemplo dentro de un hook) harían que git opere sobre otro repositorio.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
    const git = (...args: string[]) => spawnSync(
      'git',
      ['-c', `core.excludesFile=${noGlobalRules.replace(/\\/g, '/')}`, ...args],
      { cwd: repo, env, encoding: 'utf8' },
    )
    expect(git('init', '--quiet').status).toBe(0)

    const folder = join(repo, '.openmcp', 'laptop-pairings')
    const store = new LaptopPairingStore(folder)
    store.redeem(store.createPairingCode().code, 'Laptop')
    const target = '.openmcp/laptop-pairings/laptop-pairings.json'

    const ignored = git('check-ignore', '-v', '--', target)
    expect(ignored.status).toBe(0)
    expect(ignored.stdout).toContain('.openmcp/laptop-pairings/.gitignore:1:*')
    expect(git('status', '--porcelain', '--untracked-files=all').stdout).toBe('')

    // Control: sin el .gitignore propio git sí vería el archivo, así que la comprobación no es vacía.
    rmSync(join(folder, '.gitignore'))
    expect(git('check-ignore', '-q', '--', target).status).toBe(1)
    expect(git('status', '--porcelain', '--untracked-files=all').stdout).toContain('laptop-pairings.json')
  }, 20000)
})

describe('LaptopPairingStore errores y fallos de guardado', () => {
  test('los errores llevan el código HTTP que devolverá el servidor', () => {
    const store = new LaptopPairingStore()
    expect(statusOf(() => store.redeem('AAAA-BBBB-CCCC', 'Laptop'))).toBe(401)
    for (let i = 0; i < 5; i++) store.createPairingCode()
    expect(statusOf(() => store.createPairingCode())).toBe(429)

    const limited = new LaptopPairingStore()
    for (let i = 0; i < 10; i++) statusOf(() => limited.redeem('AAAA-BBBB-CCCC', 'Laptop'))
    expect(statusOf(() => limited.redeem('AAAA-BBBB-CCCC', 'Laptop'))).toBe(429)
  })

  test('el máximo de laptops da 409 y revocar una libera un cupo sin gastar el código', () => {
    const store = new LaptopPairingStore()
    for (let i = 0; i < 20; i++) store.redeem(store.createPairingCode().code, `Laptop ${i}`)
    const { code } = store.createPairingCode()
    expect(statusOf(() => store.redeem(code, 'Extra'))).toBe(409)
    expect(store.revoke(store.list()[0]!.id)).toBe(true)
    expect(store.redeem(code, 'Extra').token.length).toBeGreaterThan(20)
  })

  test('restringe el nombre que elige la laptop remota', () => {
    const store = new LaptopPairingStore()
    const { code } = store.createPairingCode()
    for (const name of ['<img src=x onerror=alert(1)>', 'a'.repeat(61), 'Laptop;x', 'Ana\nroot', '-Laptop', '']) {
      expect(statusOf(() => store.redeem(code, name))).toBe(400)
    }
    expect(store.list()).toHaveLength(0)
    expect(store.redeem(code, 'Laptop de José (oficina)').machine.displayName).toBe('Laptop de José (oficina)')
  })

  test('si no se puede guardar al canjear no sale ningún token y el código sigue usable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'laptop-pairing-'))
    try {
      const store = new LaptopPairingStore(dir)
      const { code } = store.createPairingCode()
      rmSync(dir, { recursive: true, force: true }) // simula un disco no disponible
      expect(() => store.redeem(code, 'Laptop')).toThrow()
      expect(store.list()).toHaveLength(0)
      mkdirSync(dir, { recursive: true })
      expect(store.authenticate(store.redeem(code, 'Laptop').token)).toBeDefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('la revocación falla cerrada si no se puede guardar y se persiste al reintentar', () => {
    const dir = mkdtempSync(join(tmpdir(), 'laptop-pairing-'))
    try {
      const store = new LaptopPairingStore(dir)
      const { machine, token } = store.redeem(store.createPairingCode().code, 'Laptop')
      rmSync(dir, { recursive: true, force: true }) // simula un disco no disponible
      expect(statusOf(() => store.revoke(machine.id))).toBe(500)
      expect(store.authenticate(token)).toBeUndefined()
      expect(statusOf(() => store.revoke(machine.id))).toBe(500)
      mkdirSync(dir, { recursive: true })
      expect(store.revoke(machine.id)).toBe(true)
      expect(store.revoke(machine.id)).toBe(false)
      expect(new LaptopPairingStore(dir).authenticate(token)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('LaptopPairingStore', () => {
  test('canjea un código una sola vez y autentica el token', () => {
    const c = clock()
    const store = new LaptopPairingStore(undefined, c.now)
    const { code } = store.createPairingCode()
    const { machine, token } = store.redeem(code, 'Laptop de Ana')
    expect(machine.id).toMatch(/^laptop-[0-9a-f]{12}$/)
    expect(store.authenticate(token)?.id).toBe(machine.id)
    expect(() => store.redeem(code, 'Otra')).toThrow('Invalid or expired')
    expect(store.list()).toHaveLength(1)
  })

  test('rechaza un código caducado', () => {
    const c = clock()
    const store = new LaptopPairingStore(undefined, c.now)
    const { code } = store.createPairingCode()
    c.advance(10 * 60_000 + 1)
    expect(() => store.redeem(code, 'Laptop')).toThrow('Invalid or expired')
    expect(store.list()).toHaveLength(0)
  })

  test('limita los intentos fallidos y se recupera tras la ventana', () => {
    const c = clock()
    const store = new LaptopPairingStore(undefined, c.now)
    const { code } = store.createPairingCode()
    for (let i = 0; i < 10; i++) {
      expect(() => store.redeem('AAAA-BBBB-CCCC', 'Laptop')).toThrow('Invalid or expired')
    }
    expect(() => store.redeem(code, 'Laptop')).toThrow('Too many failed')
    c.advance(61_000)
    expect(store.redeem(code, 'Laptop').token.length).toBeGreaterThan(20)
  })

  test('la revocación invalida el token de inmediato', () => {
    const store = new LaptopPairingStore()
    const { code } = store.createPairingCode()
    const { machine, token } = store.redeem(code, 'Laptop')
    expect(store.revoke(machine.id)).toBe(true)
    expect(store.authenticate(token)).toBeUndefined()
    expect(store.revoke(machine.id)).toBe(false)
    expect(store.list()[0]?.revokedAt).toBeGreaterThan(0)
  })

  test('rechaza tokens ausentes, cortos o desconocidos', () => {
    const store = new LaptopPairingStore()
    expect(store.authenticate(undefined)).toBeUndefined()
    expect(store.authenticate('corto')).toBeUndefined()
    expect(store.authenticate('x'.repeat(43))).toBeUndefined()
  })

  test('valida el nombre y limita los códigos pendientes', () => {
    const store = new LaptopPairingStore()
    const { code } = store.createPairingCode()
    expect(() => store.redeem(code, '   ')).toThrow('displayName')
    for (let i = 0; i < 4; i++) store.createPairingCode()
    expect(() => store.createPairingCode()).toThrow('Too many pending')
  })

  test('persiste solo hashes y conserva la revocación al reiniciar', () => {
    const dir = mkdtempSync(join(tmpdir(), 'laptop-pairing-'))
    try {
      const first = new LaptopPairingStore(dir)
      const { code } = first.createPairingCode()
      const { machine, token } = first.redeem(code, 'Laptop')
      const saved = readFileSync(join(dir, 'laptop-pairings.json'), 'utf8')
      expect(saved).not.toContain(token)
      expect(saved).not.toContain(code.replace(/-/g, ''))

      const second = new LaptopPairingStore(dir)
      expect(second.authenticate(token)?.id).toBe(machine.id)
      expect(second.revoke(machine.id)).toBe(true)

      const third = new LaptopPairingStore(dir)
      expect(third.authenticate(token)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
