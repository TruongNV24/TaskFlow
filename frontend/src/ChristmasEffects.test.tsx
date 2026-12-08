// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChristmasEffects from './ChristmasEffects.js'

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ChristmasEffects', () => {
  it('renders two decorated trees, real garland bulbs, snow and the night moon', () => {
    const { container } = render(<ChristmasEffects />)

    expect(container.querySelectorAll('.christmas-side-tree')).toHaveLength(2)
    expect(container.querySelectorAll('.christmas-tree-bulb')).toHaveLength(26)
    expect(container.querySelectorAll('.christmas-light-bulb')).toHaveLength(18)
    expect(container.querySelectorAll('.christmas-snowflake').length).toBeGreaterThanOrEqual(60)
    expect(container.querySelector('.christmas-moon')).not.toBeNull()
    expect(container.querySelector('audio[loop]')).not.toBeNull()
    expect(container.querySelector('.christmas-music-control')).toBeNull()
  })

  it('starts the looping background music and pauses it when unmounted', async () => {
    const { unmount } = render(<ChristmasEffects />)

    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce())

    unmount()
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce()
  })

  it('retries playback on the next user interaction when autoplay is blocked', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    play.mockRejectedValueOnce(new DOMException('Autoplay blocked', 'NotAllowedError'))
    play.mockResolvedValue(undefined)

    render(<ChristmasEffects />)
    await waitFor(() => expect(play).toHaveBeenCalledOnce())

    fireEvent.pointerDown(window)

    await waitFor(() => expect(play).toHaveBeenCalledTimes(2))
  })
})
