import { initials } from '../util'

interface Props {
  name: string
  color: string
  size?: number
  online?: boolean
  square?: boolean
}

export function Avatar({ name, color, size = 36, online, square }: Props) {
  return (
    <div
      className={`avatar${square ? ' avatar-square' : ''}`}
      style={{ width: size, height: size, background: color || '#3370ff', fontSize: Math.round(size * 0.42) }}
      title={name}
    >
      {initials(name)}
      {online !== undefined && <span className={`presence-dot${online ? ' online' : ''}`} />}
    </div>
  )
}
