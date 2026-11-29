import {
  joinVoiceChannel,
  getVoiceConnection,
  getVoiceConnections,
  createAudioPlayer,
  createAudioResource,
  entersState,
  AudioPlayerStatus,
  VoiceConnectionStatus
} from '@discordjs/voice'
import { existsSync } from 'fs'
import { join } from 'path'
import { config } from './config.js'

const SOUND_FILE_PATH = join(process.cwd(), config.soundFilePath)

// Discord allows one voice connection per guild, and @discordjs/voice already
// tracks them (getVoiceConnection(guildId)), so everything here is keyed by guild.
const players = new Map() // guildId -> AudioPlayer
const soundCooldowns = new Map() // guildId -> timeout

const humanCount = channel => channel.members.filter(m => !m.user.bot).size
const botChannelId = guildId => getVoiceConnection(guildId)?.joinConfig.channelId

export function initializeVoiceJoinNoise (client) {
  if (!config.enabled) {
    console.log('Voice Join Noise is disabled in config')
    return
  }

  client.on('voiceStateUpdate', handleVoiceStateUpdate)
  console.log('Voice Join Noise initialized!')

  // Periodic cleanup in case a leave event was missed
  setInterval(() => cleanupEmptyChannels(client), 5 * 60 * 1000)
}

export function getVoiceStatus () {
  return {
    enabled: config.enabled,
    activeConnections: config.enabled ? getVoiceConnections().size : 0,
    activeCooldowns: config.enabled ? soundCooldowns.size : 0
  }
}

export async function testSound (channel) {
  if (!config.enabled) {
    throw new Error('Voice Join Noise feature is disabled in configuration')
  }
  if (!channel) {
    throw new Error('No voice channel provided')
  }

  // Join (or move to) the caller's channel, then play right away, skipping the cooldown
  if (botChannelId(channel.guild.id) !== channel.id) {
    joinBotToChannel(channel)
  }
  await playJoiningSound(channel, { displayName: 'Test User' })
}

async function handleVoiceStateUpdate (oldState, newState) {
  const { member } = newState
  if (!member || member.user.bot) return

  const oldChannel = oldState.channel
  const newChannel = newState.channel
  if (oldChannel?.id === newChannel?.id) return // mute/deafen etc.

  if (oldChannel) await handleUserLeftChannel(oldChannel, member)
  if (newChannel) await handleUserJoinedChannel(newChannel, member)
}

async function handleUserJoinedChannel (channel, member) {
  const userCount = humanCount(channel)
  if (config.debugMode) {
    console.log(`User ${member.displayName} joined voice channel: ${channel.name} (${userCount} users)`)
  }

  const currentChannelId = botChannelId(channel.guild.id)

  if (!currentChannelId) {
    // Bot isn't in voice in this guild: join. The first user gets no sound,
    // but if others were already here (e.g. the bot restarted), greet this one.
    joinBotToChannel(channel)
    if (userCount >= 2) await playJoiningSoundWithDebounce(channel, member)
  } else if (currentChannelId === channel.id && userCount >= 2) {
    await playJoiningSoundWithDebounce(channel, member)
  }
  // Otherwise the bot is busy in another channel in this guild; stay put.
}

async function handleUserLeftChannel (channel, member) {
  if (config.debugMode) {
    console.log(`User ${member.displayName} left voice channel: ${channel.name}`)
  }
  await checkIfShouldLeaveChannel(channel)
}

async function checkIfShouldLeaveChannel (channel) {
  if (botChannelId(channel.guild.id) !== channel.id) return
  if (humanCount(channel) > 0) return

  if (config.emptyChannelDelay > 0) {
    // Wait before leaving to prevent rapid join/leave cycles
    setTimeout(() => {
      if (botChannelId(channel.guild.id) === channel.id && humanCount(channel) === 0) {
        leaveBotFromGuild(channel.guild.id, channel.name)
      }
    }, config.emptyChannelDelay)
  } else {
    leaveBotFromGuild(channel.guild.id, channel.name)
  }
}

function joinBotToChannel (channel) {
  const guildId = channel.guild.id
  const existing = getVoiceConnection(guildId)

  // joinVoiceChannel reuses (and moves) an existing connection for the guild
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfMute: false,
    selfDeaf: true
  })

  if (connection !== existing) {
    const player = createAudioPlayer()
    player.on('error', error => console.error('Audio player error:', error.message))
    connection.subscribe(player)
    players.set(guildId, player)
    setupConnectionEvents(connection, guildId)
  }

  console.log(`Bot joined voice channel: ${channel.name}`)
  return connection
}

function setupConnectionEvents (connection, guildId) {
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    if (config.debugMode) console.log(`Voice connection disconnected in guild ${guildId}, waiting to see if it recovers`)
    try {
      // Moved channel or brief network blip: the library reconnects on its own
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000)
      ])
    } catch {
      // Kicked or gone for good
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy()
    }
  })

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (config.debugMode) console.log(`Voice connection destroyed in guild ${guildId}`)
    players.get(guildId)?.stop(true)
    players.delete(guildId)
    clearCooldown(guildId)
  })
}

function leaveBotFromGuild (guildId, channelName) {
  const connection = getVoiceConnection(guildId)
  if (!connection) return
  try {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy()
  } catch (error) {
    console.warn(`Warning: Issue destroying voice connection for ${channelName}:`, error.message)
  }
  console.log(`Bot left voice channel: ${channelName}`)
}

// Leave channels that emptied without us noticing
function cleanupEmptyChannels (client) {
  const connections = getVoiceConnections()
  if (config.debugMode) {
    console.log(`Running periodic cleanup check for ${connections.size} active connections`)
  }

  for (const [guildId, connection] of connections) {
    const channel = client.guilds.cache.get(guildId)?.channels.cache.get(connection.joinConfig.channelId)
    if (!channel || humanCount(channel) === 0) {
      leaveBotFromGuild(guildId, channel?.name ?? connection.joinConfig.channelId)
    }
  }
}

function clearCooldown (guildId) {
  clearTimeout(soundCooldowns.get(guildId))
  soundCooldowns.delete(guildId)
}

async function playJoiningSound (channel, member) {
  const guildId = channel.guild.id
  const connection = getVoiceConnection(guildId)
  const player = players.get(guildId)
  if (!connection || !player) return

  if (!existsSync(SOUND_FILE_PATH)) {
    console.error(`Sound file not found: ${SOUND_FILE_PATH}`)
    return
  }

  try {
    // A freshly joined connection needs a moment before it can carry audio
    await entersState(connection, VoiceConnectionStatus.Ready, 15000)
  } catch {
    console.error(`Voice connection in ${channel.name} never became ready; skipping sound`)
    return
  }

  try {
    const resource = createAudioResource(SOUND_FILE_PATH, { inlineVolume: true })
    resource.volume.setVolume(config.soundVolume)
    player.play(resource)
    await entersState(player, AudioPlayerStatus.Playing, 5000)

    if (config.debugMode) {
      console.log(`🎵 Playing joining sound for ${member?.displayName ?? 'user'} in channel: ${channel.name}`)
    }
  } catch (error) {
    console.error('Failed to play joining sound:', error.message)
    console.log('Make sure the sound file is valid and FFmpeg is installed')
  }
}

async function playJoiningSoundWithDebounce (channel, member) {
  const guildId = channel.guild.id

  if (soundCooldowns.has(guildId)) {
    if (config.debugMode) {
      console.log(`Sound debounced for ${member.displayName} in channel: ${channel.name}`)
    }
    return
  }

  // Set the cooldown before awaiting so near-simultaneous joins are debounced too
  soundCooldowns.set(guildId, setTimeout(() => soundCooldowns.delete(guildId), config.soundDebounceDelay))
  await playJoiningSound(channel, member)
}
