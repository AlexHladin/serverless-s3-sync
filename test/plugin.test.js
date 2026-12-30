const {
  describe, it, beforeEach, afterEach
} = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const childProcess = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createPlugin } = require('./utils/create-plugin')

function createPluginWithConfig (s3Sync) {
  return createPlugin({
    serverless: {
      service: {
        custom: { __proto__: null, s3Sync },
        serverless: { config: { servicePath: '/tmp/service' } }
      }
    }
  })
}

function completedTransfer () {
  const transfer = new EventEmitter()
  queueMicrotask(() => transfer.emit('end'))
  return transfer
}

describe('ServerlessS3Sync', () => {
  const originalIsOffline = process.env.IS_OFFLINE

  afterEach(() => {
    if (originalIsOffline === undefined) {
      delete process.env.IS_OFFLINE
    } else {
      process.env.IS_OFFLINE = originalIsOffline
    }
  })

  describe('getNoSync', () => {
    it('returns true when nos3sync option is set', () => {
      const plugin = createPlugin({ options: { nos3sync: true } })
      assert.equal(plugin.getNoSync(), true)
    })

    it('returns true when custom.s3Sync.noSync is TRUE', () => {
      const plugin = createPlugin({
        serverless: {
          service: {
            custom: { s3Sync: { noSync: 'TRUE' } },
            serverless: { config: { servicePath: '/tmp' } }
          }
        }
      })
      assert.equal(plugin.getNoSync(), true)
    })

    it('returns false by default', () => {
      const plugin = createPlugin()
      assert.equal(plugin.getNoSync(), false)
    })
  })

  describe('getCustomHooks', () => {
    it('returns configured hooks', () => {
      const plugin = createPlugin({
        serverless: {
          service: {
            custom: { s3Sync: { hooks: ['after:deploy:deploy'] } },
            serverless: { config: { servicePath: '/tmp' } }
          }
        }
      })
      assert.deepEqual(plugin.getCustomHooks(), ['after:deploy:deploy'])
    })

    it('returns an empty array when hooks are not configured', () => {
      const plugin = createPlugin()
      assert.deepEqual(plugin.getCustomHooks(), [])
    })
  })

  describe('configuration without Object.prototype', () => {
    it('reads configured endpoint, noSync and hooks', () => {
      const plugin = createPluginWithConfig({
        __proto__: null,
        endpoint: 'http://localhost:4569',
        noSync: 'FALSE',
        hooks: ['after:deploy:deploy']
      })

      assert.equal(plugin.getEndpoint(), 'http://localhost:4569')
      assert.equal(plugin.getNoSync(), false)
      assert.deepEqual(plugin.getCustomHooks(), ['after:deploy:deploy'])
    })

    it('uses default settings and skips bucket work when buckets are omitted', async (t) => {
      const plugin = createPluginWithConfig({ __proto__: null })
      const createProgress = t.mock.method(plugin.progress, 'create')

      assert.equal(plugin.getEndpoint(), null)
      assert.equal(plugin.getNoSync(), false)
      assert.deepEqual(plugin.getCustomHooks(), [])

      await plugin.sync()
      await plugin.clear()
      await plugin.syncBucketTags()
      assert.equal(createProgress.mock.callCount(), 0)
    })
  })

  describe('isOffline', () => {
    it('returns true when setOffline was called', () => {
      const plugin = createPlugin()
      plugin.setOffline()
      assert.equal(plugin.isOffline(), true)
    })

    it('returns truthy when IS_OFFLINE env var is set', () => {
      process.env.IS_OFFLINE = 'true'
      const plugin = createPlugin()
      assert.ok(plugin.isOffline())
    })
  })

  describe('mergeTags', () => {
    it('updates existing tag values and appends new tags', () => {
      const plugin = createPlugin()
      const tagSet = [{ Key: 'Env', Value: 'dev' }]

      plugin.mergeTags(tagSet, [
        { Key: 'Env', Value: 'prod' },
        { Key: 'Team', Value: 'platform' }
      ])

      assert.deepEqual(tagSet, [
        { Key: 'Env', Value: 'prod' },
        { Key: 'Team', Value: 'platform' }
      ])
    })
  })

  describe('extractMetaParams', () => {
    it('merges nested param objects from glob config', () => {
      const plugin = createPlugin()
      const params = plugin.extractMetaParams({
        '*.html': {
          CacheControl: 'no-cache',
          ContentType: 'text/html'
        }
      })

      assert.deepEqual(params, {
        CacheControl: 'no-cache',
        ContentType: 'text/html'
      })
    })
  })

  describe('getBucketName', () => {
    it('resolves bucketName directly', async () => {
      const plugin = createPlugin()
      const name = await plugin.getBucketName({ bucketName: 'my-bucket' })
      assert.equal(name, 'my-bucket')
    })

    it('rejects when bucket configuration is missing', async () => {
      const plugin = createPlugin()
      await assert.rejects(
        () => plugin.getBucketName({}),
        /Unable to find bucketName/
      )
    })
  })

  describe('getLocalFiles', () => {
    let tempDir

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-sync-test-'))
    })

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('returns file paths recursively', () => {
      const nested = path.join(tempDir, 'nested')
      fs.mkdirSync(nested)
      fs.writeFileSync(path.join(tempDir, 'root.txt'), 'root')
      fs.writeFileSync(path.join(nested, 'child.txt'), 'child')

      const plugin = createPlugin()
      const files = plugin.getLocalFiles(tempDir, [])

      assert.equal(files.length, 2)
      assert.ok(files.some((file) => file.endsWith('root.txt')))
      assert.ok(files.some((file) => file.endsWith(path.join('nested', 'child.txt'))))
    })

    it('returns the input list when directory is missing', () => {
      const plugin = createPlugin()
      const files = plugin.getLocalFiles(path.join(tempDir, 'missing'), ['seed'])
      assert.deepEqual(files, ['seed'])
    })
  })

  describe('sync', () => {
    it('throws when s3Sync config fails schema validation', () => {
      assert.throws(
        () => createPlugin({
          serverless: {
            service: {
              custom: { s3Sync: { buckets: 'invalid' } },
              serverless: { config: { servicePath: '/tmp' } }
            }
          }
        }),
        /Invalid custom\.s3Sync configuration/
      )
    })

    it('resolves when s3Sync buckets array is empty', async () => {
      const plugin = createPlugin({
        serverless: {
          service: {
            custom: { s3Sync: { buckets: [] } },
            serverless: { config: { servicePath: '/tmp' } }
          }
        }
      })

      await assert.doesNotReject(() => plugin.sync())
    })

    it('applies upload defaults to a bucket in the top level array', async (t) => {
      const plugin = createPluginWithConfig([
        { __proto__: null, bucketName: 'assets', localDir: 'dist' }
      ])
      const uploadDir = t.mock.fn(completedTransfer)
      const execSync = t.mock.method(childProcess, 'execSync', () => {})
      t.mock.method(plugin, 'client', () => ({ uploadDir }))

      await plugin.sync()

      assert.equal(uploadDir.mock.callCount(), 1)
      const [params] = uploadDir.mock.calls[0].arguments
      assert.deepEqual(params.s3Params, { Bucket: 'assets', Prefix: '', ACL: 'private' })
      assert.equal(params.deleteRemoved, true)
      assert.equal(params.followSymlinks, false)
      assert.equal(params.defaultContentType, undefined)
      assert.equal(execSync.mock.callCount(), 0)
    })

    it('honors upload overrides, preserves deleteRemoved false and skips disabled buckets', async (t) => {
      const plugin = createPluginWithConfig({
        __proto__: null,
        buckets: [
          { __proto__: null, bucketName: 'disabled', enabled: false },
          {
            __proto__: null,
            bucketName: 'assets',
            bucketPrefix: 'public/',
            localDir: 'dist',
            acl: 'public-read',
            deleteRemoved: false,
            followSymlinks: true,
            defaultContentType: 'text/plain',
            preCommand: 'build-assets'
          }
        ]
      })
      const execSync = t.mock.method(childProcess, 'execSync', () => {})
      const uploadDir = t.mock.fn(() => {
        assert.equal(execSync.mock.callCount(), 1)
        return completedTransfer()
      })
      t.mock.method(plugin, 'client', () => ({ uploadDir }))

      await plugin.sync()

      assert.equal(uploadDir.mock.callCount(), 1)
      const [params] = uploadDir.mock.calls[0].arguments
      assert.deepEqual(params.s3Params, { Bucket: 'assets', Prefix: 'public/', ACL: 'public-read' })
      assert.equal(params.deleteRemoved, false)
      assert.equal(params.followSymlinks, true)
      assert.equal(params.defaultContentType, 'text/plain')
      assert.equal(execSync.mock.calls[0].arguments[0], 'build-assets')
    })
  })

  describe('clear', () => {
    it('clears configured prefixes, defaults to the bucket root and skips disabled buckets', async (t) => {
      const plugin = createPluginWithConfig({
        __proto__: null,
        buckets: [
          { __proto__: null, bucketName: 'root' },
          { __proto__: null, bucketName: 'assets', bucketPrefix: 'public/' },
          { __proto__: null, bucketName: 'disabled', enabled: false }
        ]
      })
      const deleteDir = t.mock.fn(completedTransfer)
      t.mock.method(plugin, 'client', () => ({ deleteDir }))

      await plugin.clear()

      assert.deepEqual(deleteDir.mock.calls.map(call => call.arguments[0]), [
        { Bucket: 'root', Prefix: '' },
        { Bucket: 'assets', Prefix: 'public/' }
      ])
    })
  })

  describe('syncBucketTags', () => {
    for (const [bucketPrefix, expectedPrefix] of [[undefined, ''], ['public/', 'public/']]) {
      it(`lists objects for tagging with the ${expectedPrefix ? 'configured' : 'default'} prefix`, async (t) => {
        const bucket = { __proto__: null, bucketName: 'assets', bucketTags: { Env: 'prod' } }
        if (bucketPrefix !== undefined) bucket.bucketPrefix = bucketPrefix
        const plugin = createPluginWithConfig({ __proto__: null, buckets: [bucket] })
        const objectKey = `${expectedPrefix}index.html`
        const listKeys = t.mock.method(plugin, 'listBucketObjectKeys', async () => [objectKey])
        const updateTags = t.mock.method(plugin, 'updateObjectTags', async () => {})

        await plugin.syncBucketTags()

        assert.deepEqual(listKeys.mock.calls.map(call => call.arguments), [['assets', expectedPrefix]])
        assert.deepEqual(updateTags.mock.calls.map(call => call.arguments), [
          ['assets', objectKey, [{ Key: 'Env', Value: 'prod' }]]
        ])
      })
    }
  })
})
