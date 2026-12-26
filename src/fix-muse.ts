// Compatibility patch for the macOS helper bundled with muse-client 0.4.0.
import {readFileSync,writeFileSync,renameSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'

const source=fileURLToPath(new URL('../node_modules/muse-client/native/macos/PairingHelper.swift',import.meta.url))
const swift=readFileSync(source,'utf8')
const original='peripheral.startAdvertising([CBAdvertisementDataLocalNameKey: name])'
const signature='// Modified for Muse Codex Pair: advertise the setup service during discovery.\n        '
const stock='// Name-only advertising was verified with Muse iOS. The GATT service\n        // remains published; adding its UUID to advertising can hide the name.\n        '+original
// Test discovery with two separate advertisements. Never toggle the GATT service.
const patched=signature+`advertisePhase(peripheral, showName: true)
    }
    private func advertisePhase(_ peripheral: CBPeripheralManager, showName: Bool) {
        guard !stopping, !completed, central == nil, peripheral.state == .poweredOn else { return }
        if showName {
            peripheral.startAdvertising([CBAdvertisementDataLocalNameKey: name])
        } else {
            peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [serviceID]])
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self, !self.stopping, !self.completed,
                  self.central == nil, peripheral.state == .poweredOn else { return }
            peripheral.stopAdvertising()
            self.advertisePhase(peripheral, showName: !showName)
        }`
const restored=swift.replace(patched,stock)
if (createHash('sha256').update(restored).digest('hex')!=='8d6101c462515536b085ab964862e5468cdf50d6db2702c64e9f6e3e5c8aefdc')
  throw new Error('Muse Pair が想定外の内容です。npm ci --ignore-scripts で依存関係を再インストールしてください。')
const next=restored.replace(stock,patched)
if (next!==swift) {
  const temp=source+'.'+process.pid+'.tmp'
  writeFileSync(temp,next,{flag:'wx'})
  renameSync(temp,source)
}
console.log('Bluetooth: 1.5秒ごとに機器名とサービス UUID を交互に通知します。')
