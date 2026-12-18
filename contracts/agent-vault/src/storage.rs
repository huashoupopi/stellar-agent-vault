use crate::{AgentPolicy, SpendReceipt, VaultError};
use soroban_sdk::{contracttype, Address, BytesN, Env, IntoVal, Val};

#[contracttype]
pub(crate) enum Key {
    Owner,
    Token,
    Paused,
    TotalSpent,
    SpendCount,
    Agent(Address),
    Receipt(BytesN<32>),
}

pub fn extend_instance(env: &Env) {
    let ttl = env.storage().max_ttl();
    env.storage().instance().extend_ttl(ttl / 2, ttl);
}

pub fn initialize(env: &Env, owner: &Address, token: &Address) {
    let instance = env.storage().instance();
    instance.set(&Key::Owner, owner);
    instance.set(&Key::Token, token);
    instance.set(&Key::Paused, &false);
    instance.set(&Key::TotalSpent, &0i128);
    instance.set(&Key::SpendCount, &0u64);
    extend_instance(env);
}

pub fn owner(env: &Env) -> Address {
    env.storage().instance().get(&Key::Owner).unwrap()
}

pub fn token(env: &Env) -> Address {
    env.storage().instance().get(&Key::Token).unwrap()
}

pub fn paused(env: &Env) -> bool {
    env.storage().instance().get(&Key::Paused).unwrap()
}

pub fn set_paused(env: &Env, paused: bool) {
    env.storage().instance().set(&Key::Paused, &paused);
    extend_instance(env);
}

pub fn totals(env: &Env) -> (i128, u64) {
    let instance = env.storage().instance();
    (
        instance.get(&Key::TotalSpent).unwrap(),
        instance.get(&Key::SpendCount).unwrap(),
    )
}

fn persist(env: &Env, key: Key, value: &impl IntoVal<Env, Val>) {
    let store = env.storage().persistent();
    store.set(&key, value);
    let ttl = env.storage().max_ttl();
    store.extend_ttl(&key, ttl / 2, ttl);
}

pub fn policy(env: &Env, agent: &Address) -> Option<AgentPolicy> {
    env.storage().persistent().get(&Key::Agent(agent.clone()))
}

pub fn save_policy(env: &Env, agent: &Address, policy: &AgentPolicy) {
    persist(env, Key::Agent(agent.clone()), policy);
    extend_instance(env);
}

pub fn has_receipt(env: &Env, invoice_id: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .has(&Key::Receipt(invoice_id.clone()))
}

pub fn receipt(env: &Env, invoice_id: BytesN<32>) -> Option<SpendReceipt> {
    env.storage().persistent().get(&Key::Receipt(invoice_id))
}

fn add_spend((total, count): (i128, u64), amount: i128) -> Result<(i128, u64), VaultError> {
    Ok((
        total
            .checked_add(amount)
            .ok_or(VaultError::ArithmeticOverflow)?,
        count.checked_add(1).ok_or(VaultError::ArithmeticOverflow)?,
    ))
}

pub fn record_spend(
    env: &Env,
    mut policy: AgentPolicy,
    invoice_id: &BytesN<32>,
    receipt: &SpendReceipt,
) -> Result<(), VaultError> {
    (policy.total_spent, policy.tx_count) =
        add_spend((policy.total_spent, policy.tx_count), receipt.amount)?;
    let (total, count) = add_spend(totals(env), receipt.amount)?;
    let instance = env.storage().instance();
    instance.set(&Key::TotalSpent, &total);
    instance.set(&Key::SpendCount, &count);
    save_policy(env, &receipt.agent, &policy);
    persist(env, Key::Receipt(invoice_id.clone()), receipt);
    Ok(())
}
