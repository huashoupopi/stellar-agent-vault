use crate::VaultError;
use soroban_sdk::{contracttype, Address, BytesN, Vec};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInfo {
    pub owner: Address,
    pub token: Address,
    pub paused: bool,
    pub balance: i128,
    pub total_spent: i128,
    pub spend_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub active: bool,
    pub max_per_tx: i128,
    pub window_limit: i128,
    pub window_ledgers: u32,
    pub window_start_ledger: u32,
    pub window_spent: i128,
    pub expires_at_ledger: u32,
    pub allowed_recipients: Vec<Address>,
    pub total_spent: i128,
    pub tx_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicyView {
    pub policy: AgentPolicy,
    pub effective_window_spent: i128,
    pub remaining_window_budget: i128,
    pub is_expired: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendReceipt {
    pub agent: Address,
    pub recipient: Address,
    pub amount: i128,
    pub ledger: u32,
    pub resource_hash: BytesN<32>,
}

impl AgentPolicy {
    fn is_expired(&self, ledger: u32) -> bool {
        self.expires_at_ledger != 0 && ledger > self.expires_at_ledger
    }

    fn window_at(&self, ledger: u32) -> (u32, i128) {
        if ledger >= self.window_start_ledger.saturating_add(self.window_ledgers) {
            (ledger, 0)
        } else {
            (self.window_start_ledger, self.window_spent)
        }
    }

    pub fn check_payment(
        &self,
        recipient: &Address,
        amount: i128,
        ledger: u32,
    ) -> Result<(), VaultError> {
        if !self.active {
            return Err(VaultError::AgentUnauthorized);
        }
        if self.is_expired(ledger) {
            return Err(VaultError::PolicyExpired);
        }
        if !self.allowed_recipients.is_empty() && !self.allowed_recipients.contains(recipient) {
            return Err(VaultError::RecipientNotAllowed);
        }
        if amount > self.max_per_tx {
            return Err(VaultError::ExceedsPerTxLimit);
        }
        Ok(())
    }

    pub fn charge_window(&mut self, ledger: u32, amount: i128) -> Result<(), VaultError> {
        let (start, spent) = self.window_at(ledger);
        let next = spent
            .checked_add(amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        if next > self.window_limit {
            return Err(VaultError::ExceedsWindowLimit);
        }
        self.window_start_ledger = start;
        self.window_spent = next;
        Ok(())
    }

    pub fn view(self, ledger: u32) -> AgentPolicyView {
        let (_, effective_window_spent) = self.window_at(ledger);
        AgentPolicyView {
            effective_window_spent,
            remaining_window_budget: self.window_limit - effective_window_spent,
            is_expired: self.is_expired(ledger),
            policy: self,
        }
    }
}
