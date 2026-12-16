import { useEffect, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'

export function MenuSelect({ label, value, options, onChange, disabled = false, placeholder = '', variant = 'outline', size = 'sm', className }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  const text = options.find(option => option.id === value)?.label ?? placeholder
  return <Menu open={open} portal minWidthFromAnchor className={className} items={options} selectedId={value}
    onClose={() => setOpen(false)} onSelect={id => { setOpen(false); if (id !== value) onChange(id) }}
    anchor={<Button variant={variant} size={size} className="tripo-dsh-select" disabled={disabled}
      aria-haspopup="menu" aria-expanded={open} aria-label={`${label} · ${text}`} onClick={() => setOpen(!open)}>
      <span>{text}</span>
      <IconChevronDownOutlineRegular />
    </Button>} />
}
