import { isIP } from 'node:net';

const PRIVATE_IPV4_CIDRS: Array<[bigint, number]> = [
  [0x00000000n, 8], [0x0a000000n, 8], [0x64400000n, 10], [0x7f000000n, 8],
  [0xa9fe0000n, 16], [0xac100000n, 12], [0xc0000000n, 24], [0xc0000200n, 24],
  [0xc0586300n, 24], [0xc0a80000n, 16], [0xc6120000n, 15], [0xc6336400n, 22],
  [0xcb007100n, 24], [0xe0000000n, 4], [0xf0000000n, 4],
];
const ALWAYS_BLOCKED_IPV4_CIDRS: Array<[bigint, number]> = [
  [0x00000000n, 8], [0xa9fe0000n, 16], [0xc0000000n, 24], [0xc0000200n, 24],
  [0xc0586300n, 24], [0xc6120000n, 15], [0xc6336400n, 22], [0xcb007100n, 24],
  [0xe0000000n, 4], [0xf0000000n, 4],
];
const IPV6_DOCUMENTATION_CIDRS: Array<[bigint, number]> = [
  [0x20010db8000000000000000000000000n, 32],
  [0x3fff0000000000000000000000000000n, 20],
];

function ipv4Number(ip: string): bigint | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return undefined;
  const values = parts.map(Number);
  if (values.some((value) => value > 255)) return undefined;
  return values.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function ipv6Number(ip: string): bigint | undefined {
  let value = ip.toLowerCase();
  if (value.includes('.')) {
    const separator = value.lastIndexOf(':');
    if (separator < 0) return undefined;
    const ipv4 = ipv4Number(value.slice(separator + 1));
    if (ipv4 === undefined) return undefined;
    const words = [(ipv4 >> 16n) & 0xffffn, ipv4 & 0xffffn]
      .map((word) => word.toString(16))
      .join(':');
    value = `${value.slice(0, separator + 1)}${words}`;
  }
  if (!value.includes(':')) return undefined;
  const halves = value.split('::');
  if (halves.length > 2) return undefined;
  const parseGroups = (text: string): number[] | undefined => {
    if (!text) return [];
    const groups = text.split(':');
    if (groups.length > 8 || groups.some((group) => !/^[\da-f]{1,4}$/.test(group))) return undefined;
    return groups.map((group) => Number.parseInt(group, 16));
  };
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  return groups.reduce((number, group) => (number << 16n) | BigInt(group), 0n);
}

function inCidr(value: bigint, base: bigint, prefix: number, bits = 128): boolean {
  const shift = BigInt(bits - prefix);
  return (value >> shift) === (base >> shift);
}

function isBlockedIpv4Number(number: bigint): boolean {
  return PRIVATE_IPV4_CIDRS.some(([base, prefix]) => inCidr(number, base, prefix, 32));
}

function isIpv6TransitionNumber(number: bigint): boolean {
  if ((number >> 32n) === 0xffffn) return true; // IPv4-mapped
  if ((number >> 32n) === 0xffff0000n) return true; // IPv4-translated
  if (inCidr(number, 0x64ff9b000000000000000000000000n, 96)) return true; // NAT64 well-known prefix
  if (inCidr(number, 0x64ff9b000100000000000000000000n, 48)) return true; // Local-use NAT64 prefix
  if ((number >> 112n) === 0x2002n) return true; // 6to4
  if (inCidr(number, 0x20010000000000000000000000000000n, 23)) return true; // Teredo/ORCHID/IETF assignments
  if (number > 1n && number < 0x100000000n) return true; // IPv4-compatible, except loopback
  const interfaceId = number & 0xffffffffffffn;
  const interfaceWords = interfaceId >> 32n;
  return interfaceWords === 0x5efen || interfaceWords === 0x2005efen; // ISATAP
}

function isAlwaysBlockedIpv6Number(number: bigint): boolean {
  if (number === 1n) return false; // ::1 can use the explicit private-origin opt-in, like 127.0.0.1.
  if (isIpv6TransitionNumber(number)) return true;
  if (inCidr(number, 0xfe800000000000000000000000000000n, 10)) return true; // Link-local
  if ((number & 0xff00n) === 0xff00n) return true; // Multicast
  if (number === 0xfd000ec2000000000000000000000254n) return true; // AWS IMDS IPv6
  if (IPV6_DOCUMENTATION_CIDRS.some(([base, prefix]) => inCidr(number, base, prefix))) return true;
  if (inCidr(number, 0xfc000000000000000000000000000000n, 7)) return false; // Unique-local
  return (number >> 125n) !== 1n; // Reserve opt-in for global unicast, ULA and loopback only.
}

/** Conservative public-address check: documentation and every IPv6 transition form are denied. */
export function isBlockedIp(input: string): boolean {
  const value = input.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = isIP(value);
  if (family === 4) {
    const number = ipv4Number(value);
    return number === undefined || isBlockedIpv4Number(number);
  }
  if (family !== 6) return true;
  const number = ipv6Number(value);
  if (number === undefined || isAlwaysBlockedIp(value)) return true;
  if (inCidr(number, 0xfc000000000000000000000000000000n, 7) || number === 1n) return true;
  return (number >> 125n) !== 1n; // Only 2000::/3 global unicast remains eligible.
}

/** Metadata, link-local, transition and other non-private special ranges remain denied with an opt-in. */
export function isAlwaysBlockedIp(input: string): boolean {
  const value = input.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (isIP(value) === 4) {
    const number = ipv4Number(value);
    if (number === undefined) return true;
    return number === 0xa9fea9fen // AWS IMDS
      || number === 0x646464c8n // Alibaba metadata (100.100.100.200)
      || ALWAYS_BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inCidr(number, base, prefix, 32));
  }
  if (isIP(value) !== 6) return true;
  const number = ipv6Number(value);
  return number === undefined || isAlwaysBlockedIpv6Number(number);
}
