use crate::SpendReceipt;
use soroban_sdk::{contractevent, Address, BytesN};

#[contractevent]
pub struct Deposit {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Withdraw {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct PauseChanged {
    pub paused: bool,
}

#[contractevent]
pub struct AgentRegistered {
    #[topic]
    pub agent: Address,
    pub max_per_tx: i128,
    pub window_limit: i128,
    pub window_ledgers: u32,
    pub expires_at_ledger: u32,
}

#[contractevent]
pub struct AgentRevoked {
    #[topic]
    pub agent: Address,
}

#[contractevent(data_format = "single-value")]
pub struct Spend {
    #[topic]
    pub invoice_id: BytesN<32>,
    pub receipt: SpendReceipt,
}
