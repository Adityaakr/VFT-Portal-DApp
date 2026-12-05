// Child of rc-e-indexer-config.test.mjs: starts LocalStorage on a database whose factory row is
// given in ROW (JSON), with the environment the parent set; prints what happened as JSON.
const { lib, FakeStore, silent } = await import('./_harness.mjs')
const out = {}
try {
  const { LocalStorage } = await lib('processing/storage/local.storage.js')
  const { EntitiesService } = await lib('processing/entities.service.js')
  const { BatchService } = await lib('processing/batch.service.js')
  const { DnsService, getDnsService } = await lib('dns/dns.service.js')
  const { Factory } = await lib('model/index.js')
  const { config } = await lib('config.js')
  const store = new FakeStore()
  if (process.env.ROW) await store.save(new Factory({ meta: '', coinMeta: '', ...JSON.parse(process.env.ROW) }))
  if (process.env.DNS_ANSWER) globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).endsWith('/contract') ? { contract: '0x' + '0d'.repeat(32) } : { address: process.env.DNS_ANSWER }) })
  const dns = config.factoryProgram ? new DnsService(undefined) : await getDnsService(config.dnsApiUrl).catch(() => new DnsService(undefined))
  const storage = new LocalStorage(store, () => dns.getAddressByName(config.dnsProgramName))
  const lines = await silent(async () => {
    await storage.waitInit()
    const svc = new EntitiesService(storage, new BatchService(store), dns)
    await svc.init()
    out.accepts = Object.fromEntries((process.env.CHECK ?? '').split(',').filter(Boolean).map((a) => [a.slice(0, 6), svc.isFactory(a)]))
  })
  out.row = await store.findOne(Factory, { where: {} })
  out.log = [...lines.warn, ...lines.error].map((l) => l.slice(0, 160))
} catch (e) {
  out.error = String(e.message).slice(0, 220)
}
console.log('RESULT ' + JSON.stringify(out))
