import { ethers } from 'ethers'

// ethers v5 resolves names by reading the ENSv1 registry. ENSv2 names are only
// reachable through the Universal Resolver, which also keeps serving ENSv1 names.
// https://docs.ens.domains/web/ensv2-readiness
const UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe'
const UNIVERSAL_RESOLVER_CHAIN_IDS = [1, 11155111] // Mainnet and Sepolia
const ETH_COIN_TYPE = 60
const ABI = [
  'function requireResolver(bytes name) view returns (tuple(bytes name, uint256 offset, bytes32 node, address resolver, bool extended))',
  'function reverse(bytes lookupAddress, uint256 coinType) view returns (string primary, address resolver, address reverseResolver)'
]

const { BaseProvider, Resolver } = ethers.providers
const { getResolver, lookupAddress } = BaseProvider.prototype

async function getUniversalResolver(
  provider: ethers.providers.BaseProvider
): Promise<ethers.Contract | null> {
  const { chainId } = await provider.getNetwork()
  return UNIVERSAL_RESOLVER_CHAIN_IDS.includes(chainId)
    ? new ethers.Contract(UNIVERSAL_RESOLVER, ABI, provider)
    : null
}

// Patches the prototype so it applies to every provider, signer and contract,
// including the ones created by the code snippets. `resolveName` uses `getResolver`.
BaseProvider.prototype.getResolver = async function(name) {
  const universalResolver = await getUniversalResolver(this)
  if (!universalResolver) {
    return getResolver.call(this, name)
  }

  try {
    const info = await universalResolver.requireResolver(
      ethers.utils.dnsEncode(name)
    )
    const resolver = new Resolver(this, info.resolver, name)
    resolver._supportsEip2544 = Promise.resolve(info.extended)
    return resolver
  } catch (e) {
    return null
  }
}

BaseProvider.prototype.lookupAddress = async function(address) {
  const universalResolver = await getUniversalResolver(this)
  if (!universalResolver) {
    return lookupAddress.call(this, address)
  }

  const lookup = ethers.utils.getAddress(await address)
  try {
    const { primary } = await universalResolver.reverse(lookup, ETH_COIN_TYPE, {
      ccipReadEnabled: true
    })
    return primary || null
  } catch (e) {
    return null
  }
}
