#![no_std]

mod errors;
mod events;
mod storage;
mod types;

#[cfg(test)]
mod test;

pub use errors::VaultError;
use soroban_sdk::{contract, contractimpl, token::TokenClient, Address, BytesN, Env, Vec};
pub use types::{AgentPolicy, AgentPolicyView, SpendReceipt, VaultInfo};

const MAX_RECIPIENTS: u32 = 16;

#[contract]
pub struct AgentVault;

fn validate_payout(env: &Env, to: &Address, amount: i128) -> Result<Address, VaultError> {
    if amount <= 0 {
        return Err(VaultError::InvalidAmount);
    }
    let vault = env.current_contract_address();
    if to == &vault {
        return Err(VaultError::InvalidRecipient);
    }
    Ok(vault)
}

fn funded_token<'a>(
    env: &'a Env,
    vault: &Address,
    amount: i128,
) -> Result<TokenClient<'a>, VaultError> {
    let token = TokenClient::new(env, &storage::token(env));
    if token.balance(vault) < amount {
        return Err(VaultError::InsufficientVaultBalance);
    }
    Ok(token)
}

#[contractimpl]
impl AgentVault {
    pub fn __constructor(env: Env, owner: Address, token: Address) {
        storage::initialize(&env, &owner, &token);
    }

    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), VaultError> {
        from.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        let token = TokenClient::new(&env, &storage::token(&env));
        token.transfer(&from, env.current_contract_address(), &amount);
        storage::extend_instance(&env);
        events::Deposit { from, amount }.publish(&env);
        Ok(())
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), VaultError> {
        storage::owner(&env).require_auth();
        let vault = validate_payout(&env, &to, amount)?;
        let token = funded_token(&env, &vault, amount)?;
        token.transfer(&vault, &to, &amount);
        storage::extend_instance(&env);
        events::Withdraw { to, amount }.publish(&env);
        Ok(())
    }

    /// Stops agent spending only. The owner can still recover funds.
    pub fn set_paused(env: Env, paused: bool) {
        storage::owner(&env).require_auth();
        storage::set_paused(&env, paused);
        events::PauseChanged { paused }.publish(&env);
    }

    /// Re-registration reactivates the agent and starts a fresh window.
    /// Lifetime spend and transaction count survive revocation and replacement.
    pub fn register_agent(
        env: Env,
        agent: Address,
        max_per_tx: i128,
        window_limit: i128,
        window_ledgers: u32,
        expires_at_ledger: u32,
        allowed_recipients: Vec<Address>,
    ) -> Result<(), VaultError> {
        storage::owner(&env).require_auth();
        let ledger = env.ledger().sequence();
        if agent == env.current_contract_address()
            || max_per_tx <= 0
            || window_limit < max_per_tx
            || window_ledgers == 0
            || (expires_at_ledger != 0 && expires_at_ledger <= ledger)
        {
            return Err(VaultError::InvalidPolicy);
        }
        if allowed_recipients.len() > MAX_RECIPIENTS {
            return Err(VaultError::TooManyRecipients);
        }
        let (total_spent, tx_count) = storage::policy(&env, &agent)
            .map(|p| (p.total_spent, p.tx_count))
            .unwrap_or_default();
        let policy = AgentPolicy {
            active: true,
            max_per_tx,
            window_limit,
            window_ledgers,
            window_start_ledger: ledger,
            window_spent: 0,
            expires_at_ledger,
            allowed_recipients,
            total_spent,
            tx_count,
        };
        storage::save_policy(&env, &agent, &policy);
        events::AgentRegistered {
            agent,
            max_per_tx,
            window_limit,
            window_ledgers,
            expires_at_ledger,
        }
        .publish(&env);
        Ok(())
    }

    pub fn revoke_agent(env: Env, agent: Address) -> Result<(), VaultError> {
        storage::owner(&env).require_auth();
        let mut policy = storage::policy(&env, &agent).ok_or(VaultError::AgentUnauthorized)?;
        policy.active = false;
        storage::save_policy(&env, &agent, &policy);
        events::AgentRevoked { agent }.publish(&env);
        Ok(())
    }

    pub fn spend(
        env: Env,
        agent: Address,
        recipient: Address,
        amount: i128,
        invoice_id: BytesN<32>,
        resource_hash: BytesN<32>,
    ) -> Result<SpendReceipt, VaultError> {
        agent.require_auth();
        if storage::paused(&env) {
            return Err(VaultError::VaultPaused);
        }
        let vault = validate_payout(&env, &recipient, amount)?;
        let ledger = env.ledger().sequence();
        let mut policy = storage::policy(&env, &agent).ok_or(VaultError::AgentUnauthorized)?;
        policy.check_payment(&recipient, amount, ledger)?;
        if storage::has_receipt(&env, &invoice_id) {
            return Err(VaultError::DuplicateInvoice);
        }
        policy.charge_window(ledger, amount)?;
        let token = funded_token(&env, &vault, amount)?;
        let receipt = SpendReceipt {
            agent,
            recipient,
            amount,
            ledger,
            resource_hash,
        };
        storage::record_spend(&env, policy, &invoice_id, &receipt)?;
        token.transfer(&vault, &receipt.recipient, &amount);
        events::Spend {
            invoice_id,
            receipt: receipt.clone(),
        }
        .publish(&env);
        Ok(receipt)
    }

    pub fn vault_info(env: Env) -> VaultInfo {
        let token = storage::token(&env);
        let balance = TokenClient::new(&env, &token).balance(&env.current_contract_address());
        let (total_spent, spend_count) = storage::totals(&env);
        VaultInfo {
            owner: storage::owner(&env),
            token,
            paused: storage::paused(&env),
            balance,
            total_spent,
            spend_count,
        }
    }

    pub fn get_agent_policy(env: Env, agent: Address) -> Option<AgentPolicyView> {
        storage::policy(&env, &agent).map(|policy| policy.view(env.ledger().sequence()))
    }

    pub fn get_receipt(env: Env, invoice_id: BytesN<32>) -> Option<SpendReceipt> {
        storage::receipt(&env, invoice_id)
    }
}
