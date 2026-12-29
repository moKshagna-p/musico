import { useState } from 'react'
import { FiEye, FiEyeOff } from 'react-icons/fi'

export default function PasswordField({ label, name, ...props }) {
  const [visible, setVisible] = useState(false)
  const Icon = visible ? FiEyeOff : FiEye
  return (
    <div>
      <label htmlFor={name} className="mb-1.5 block text-sm text-muted">{label}</label>
      <div className="relative">
        <input
          {...props}
          id={name}
          name={name}
          type={visible ? 'text' : 'password'}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full rounded-2xl border border-white/10 bg-white/[0.03] py-3.5 pl-4 pr-12 text-paper placeholder:text-muted/70 outline-none focus:border-white/35"
        />
        <button
          type="button"
          className="absolute inset-y-0 right-0 grid w-12 place-items-center rounded-xl text-muted hover:text-paper focus-visible:outline focus-visible:outline-paper"
          onMouseDown={event => event.preventDefault()}
          onClick={() => setVisible(value => !value)}
        >
          <Icon aria-hidden="true" size={19} />
          <span className="sr-only">{visible ? 'Hide' : 'Show'} {label.toLowerCase()}</span>
        </button>
      </div>
    </div>
  )
}
