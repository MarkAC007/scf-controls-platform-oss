// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A person's initials in a circle. Decorative: the name it stands for is always written beside
 * it (or read out for a screen reader), so the mark itself is hidden from assistive technology.
 */
import { initialsOf } from '../../data/taskModel'

export interface AvatarProps {
  name: string
  /** sm: 20px, inside a card or a table row; md: 24px. */
  size?: 'sm' | 'md'
}

export default function Avatar({ name, size = 'sm' }: AvatarProps) {
  return <span className={`avatar avatar--${size}`} aria-hidden="true">{initialsOf(name)}</span>
}
