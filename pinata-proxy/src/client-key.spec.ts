import { clientKey, networkKey } from './client-key';

describe('clientKey', () => {
  it('keeps an IPv4 address whole', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('203.0.113.8')).not.toBe(clientKey('203.0.113.7'));
  });

  it('buckets IPv6 addresses by their /64', () => {
    const a = clientKey('2001:db8:abcd:12:1111:2222:3333:4444');
    expect(a).toBe('2001:db8:abcd:12::/64');
    expect(clientKey('2001:db8:abcd:12::1')).toBe(a);
    expect(clientKey('2001:0DB8:ABCD:0012:ffff:ffff:ffff:ffff')).toBe(a);
    expect(clientKey('2001:db8:abcd:13::1')).not.toBe(a);
  });

  it('expands :: wherever it is', () => {
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('2001:db8::')).toBe('2001:db8:0:0::/64');
    expect(clientKey('2001:db8::5:6:7:8:9')).toBe('2001:db8:0:5::/64');
    expect(clientKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('treats IPv4-mapped IPv6 as the IPv4 address', () => {
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::FFFF:cb00:7107')).toBe('203.0.113.7');
    expect(clientKey('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('puts anything else in one shared bucket', () => {
    for (const bad of [undefined, '', 'unknown', '1.2.3', 'x::y', '1:2:3'])
      expect(clientKey(bad)).toBe('unknown');
  });

  it('R-15: groups an IPv6 /64 bucket into its /48; IPv4 has no network', () => {
    expect(networkKey(clientKey('2001:db8:abcd:12::1'))).toBe(
      '2001:db8:abcd::/48',
    );
    expect(networkKey(clientKey('2001:db8:abcd:ffff::1'))).toBe(
      '2001:db8:abcd::/48',
    );
    expect(networkKey(clientKey('2001:db8:abce:12::1'))).toBe(
      '2001:db8:abce::/48',
    );
    expect(networkKey('203.0.113.7')).toBeUndefined();
    expect(networkKey('unknown')).toBeUndefined();
  });
});
