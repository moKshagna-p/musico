import { FiArrowLeft, FiLogOut } from 'react-icons/fi'
import { Link, Navigate } from 'react-router-dom'

import PageTransition from '../components/ui/PageTransition.jsx'
import ConnectedAccounts from '../components/user/ConnectedAccounts.jsx'
import { useAuth } from '../hooks/useAuth.js'

export default function Settings() {
  const { user, isPending, signOutCurrentUser } = useAuth()
  if (isPending) return null
  if (!user) return <Navigate to="/auth" replace />

  return (
    <PageTransition>
      <div className="mx-auto max-w-xl py-8 text-paper">
        <Link to="/profile" className="inline-flex items-center gap-2 text-sm text-muted hover:text-paper">
          <FiArrowLeft aria-hidden="true" /> Profile
        </Link>
        <h1 className="mt-5 font-display text-5xl">Settings</h1>
        <ConnectedAccounts key={user.id} user={user} />
        <button onClick={signOutCurrentUser} className="mt-6 inline-flex items-center gap-2 rounded-full border border-white/15 px-4 py-2 text-sm hover:border-white/40">
          <FiLogOut aria-hidden="true" /> Sign Out
        </button>
      </div>
    </PageTransition>
  )
}
