import { ethers } from 'ethers'
import { ensNormalize } from '@ethersproject/hash'

// ethers v5 resolves names by reading the ENSv1 registry. ENSv2 names are only
// reachable through the Universal Resolver, which also keeps serving ENSv1 names.
// https://docs.ens.domains/web/ensv2-readiness
const UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe'
const UNIVERSAL_RESOLVER_CHAIN_IDS = [1, 11155111] // Mainnet and Sepolia
const ETH_COIN_TYPE = 60
const CCIP_READ = { ccipReadEnabled: true }
const ABI = [
  'function requireResolver(bytes name) view returns (tuple(bytes name, uint256 offset, bytes32 node, address resolver, bool extended))',
  'function resolve(bytes name, bytes data) view returns (bytes result, address resolver)',
  'function reverse(bytes lookupAddress, uint256 coinType) view returns (string primary, address resolver, address reverseResolver)',
  'error ResolverNotFound(bytes name)',
  'error ResolverNotContract(bytes name, address resolver)',
  'error UnsupportedResolverProfile(bytes4 selector)',
  'error ResolverError(bytes errorData)',
  'error ReverseAddressMismatch(string primary, bytes primaryAddress)',
  'error HttpError(uint16 status, string message)'
]
// The errors that mean "there is no such name or record"
const NOT_FOUND_ERRORS = [
  'ResolverNotFound',
  'ResolverNotContract',
  'UnsupportedResolverProfile',
  'ResolverError',
  'ReverseAddressMismatch'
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

// Returns null if the name or record does not exist. Any other failure, such as
// an RPC or gateway error, is thrown so it is not mistaken for a missing name.
async function nullIfNotFound(call: Promise<any>): Promise<any> {
  try {
    return await call
  } catch (e) {
    if (e.code !== ethers.errors.CALL_EXCEPTION) {
      throw e
    }
    if (NOT_FOUND_ERRORS.includes(e.errorName)) {
      return null
    }
    // ethers reports a failed request as CALL_EXCEPTION too, and its Resolver
    // turns that code into null, so throw the original error instead.
    throw e.error || new Error(`ENS lookup failed: ${e.message}`)
  }
}

function normalize(name: string): string | null {
  try {
    return ensNormalize(name)
  } catch (e) {
    return null // Not a valid ENS name
  }
}

// ethers.utils.dnsEncode rejects labels over 63 bytes, ENS allows up to 255
function dnsEncode(name: string): string {
  const labels = name.split('.').map(label => ethers.utils.toUtf8Bytes(label))
  if (labels.some(label => label.length > 255)) {
    throw new Error('invalid ENS name; label exceeds 255 bytes')
  }
  return ethers.utils.hexConcat([
    ...labels.map(label => ethers.utils.concat([[label.length], label])),
    [0]
  ])
}

// Patches the prototype so it applies to every provider, signer and contract,
// including the ones created by the code snippets. `resolveName` uses `getResolver`.
BaseProvider.prototype.getResolver = async function(name) {
  const universalResolver = await getUniversalResolver(this)
  if (!universalResolver) {
    return getResolver.call(this, name)
  }

  const normalizedName = normalize(name)
  if (!normalizedName) {
    return null
  }

  const encodedName = dnsEncode(normalizedName)
  const info = await nullIfNotFound(
    universalResolver.requireResolver(encodedName)
  )
  if (!info) {
    return null
  }

  const resolver = new Resolver(this, info.resolver, name)
  resolver._supportsEip2544 = Promise.resolve(info.extended)
  // Every record of the resolver (address, text, content hash) is read with this
  resolver._fetch = async (selector, parameters = '0x') => {
    const data = ethers.utils.hexConcat([selector, info.node, parameters])
    const response = await nullIfNotFound(
      universalResolver.resolve(encodedName, data, CCIP_READ)
    )
    return response && response.result
  }
  return resolver
}

BaseProvider.prototype.lookupAddress = async function(address) {
  const universalResolver = await getUniversalResolver(this)
  if (!universalResolver) {
    return lookupAddress.call(this, address)
  }

  const lookup = ethers.utils.getAddress(await address)
  const response = await nullIfNotFound(
    universalResolver.reverse(lookup, ETH_COIN_TYPE, CCIP_READ)
  )
  const name = response && response.primary
  // A name that is not normalized can resolve to another address (ENSIP-19)
  return name && normalize(name) === name ? name : null
}
