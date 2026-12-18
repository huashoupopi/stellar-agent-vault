use super::*;
use soroban_sdk::{
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, AuthorizedFunction, EnvTestConfig, Events as _, Ledger as _, MockAuth,
        MockAuthInvoke,
    },
    token::StellarAssetClient,
    vec, Address, BytesN, Env, Event, IntoVal, InvokeError, Symbol, Val, Vec,
};

struct Fixture {
    env: Env,
    owner: Address,
    token: Address,
    vault: Address,
    agent: Address,
    merchant: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_protocol_version(30);
        env.ledger().set_sequence_number(100);
        let owner = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        let vault = env.register(AgentVault, (&owner, &token));
        env.mock_all_auths();
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        Self {
            env,
            owner,
            token,
            vault,
            agent,
            merchant,
        }
    }

    fn client(&self) -> AgentVaultClient<'_> {
        AgentVaultClient::new(&self.env, &self.vault)
    }

    fn asset(&self) -> StellarAssetClient<'_> {
        StellarAssetClient::new(&self.env, &self.token)
    }

    fn fund(&self, amount: i128) {
        self.asset().mint(&self.owner, &amount);
        self.client().deposit(&self.owner, &amount);
    }

    fn register(&self, recipients: Vec<Address>) {
        self.client()
            .register_agent(&self.agent, &40, &60, &10, &0, &recipients);
    }

    fn policy(&self) -> AgentPolicyView {
        self.client().get_agent_policy(&self.agent).unwrap()
    }

    fn bytes(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }

    fn spend(&self, amount: i128, invoice: u8) -> SpendReceipt {
        self.client().spend(
            &self.agent,
            &self.merchant,
            &amount,
            &self.bytes(invoice),
            &self.bytes(42),
        )
    }

    fn reject(&self, amount: i128, invoice: u8, error: VaultError) {
        let id = self.bytes(invoice);
        let vault = self.client();
        let before = vault.get_receipt(&id);
        assert_eq!(
            vault.try_spend(&self.agent, &self.merchant, &amount, &id, &self.bytes(42)),
            Err(Ok(error))
        );
        assert_eq!(vault.get_receipt(&id), before);
    }

    fn assert_event(&self, event: impl Event) {
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.vault),
            [event.to_xdr(&self.env, &self.vault)]
        );
    }

    fn assert_auth(&self, signer: &Address, name: &str, args: impl IntoVal<Env, Vec<Val>>) {
        let auths = self.env.auths();
        assert_eq!(auths.len(), 1);
        assert_eq!(&auths[0].0, signer);
        assert_eq!(
            auths[0].1.function,
            AuthorizedFunction::Contract((
                self.vault.clone(),
                Symbol::new(&self.env, name),
                args.into_val(&self.env),
            ))
        );
    }
}

#[test]
fn constructor_initializes_an_empty_vault() {
    let f = Fixture::new();
    assert_eq!(
        f.client().vault_info(),
        VaultInfo {
            owner: f.owner,
            token: f.token,
            paused: false,
            balance: 0,
            total_spent: 0,
            spend_count: 0,
        }
    );
}

#[test]
fn constructor_cannot_be_called_again() {
    let f = Fixture::new();
    let before = f.client().vault_info();
    let result = f.env.try_invoke_contract::<(), soroban_sdk::Error>(
        &f.vault,
        &Symbol::new(&f.env, "__constructor"),
        (&f.agent, &f.token).into_val(&f.env),
    );
    assert!(result.is_err());
    assert_eq!(f.client().vault_info(), before);
}

#[test]
fn direct_sac_transfers_and_paused_deposits_are_recoverable() {
    let f = Fixture::new();
    let vault = f.client();
    f.asset().mint(&f.owner, &20);
    f.asset().transfer(&f.owner, &f.vault, &13);
    assert_eq!(vault.vault_info().balance, 13);
    vault.set_paused(&true);
    vault.deposit(&f.owner, &7);
    vault.withdraw(&f.owner, &20);
    assert_eq!(f.asset().balance(&f.owner), 20);
    assert_eq!(vault.vault_info().balance, 0);
}

#[test]
fn deposit_and_owner_withdrawal_use_live_sac_balances() {
    let f = Fixture::new();
    let vault = f.client();
    let donor = Address::generate(&f.env);
    f.fund(100);
    assert_eq!(f.asset().balance(&f.owner), 0);
    f.asset().mint(&donor, &50);
    vault.deposit(&donor, &30);
    f.assert_auth(&donor, "deposit", (&donor, 30i128));
    f.assert_event(events::Deposit {
        from: donor.clone(),
        amount: 30,
    });
    assert_eq!(f.asset().balance(&donor), 20);
    assert_eq!(vault.vault_info().balance, 130);

    vault.set_paused(&true);
    f.assert_auth(&f.owner, "set_paused", (true,));
    f.assert_event(events::PauseChanged { paused: true });
    vault.withdraw(&donor, &40);
    f.assert_auth(&f.owner, "withdraw", (&donor, 40i128));
    f.assert_event(events::Withdraw {
        to: donor.clone(),
        amount: 40,
    });
    assert_eq!(f.asset().balance(&donor), 60);
    vault.withdraw(&f.owner, &90);
    assert_eq!(f.asset().balance(&f.owner), 90);
    let info = vault.vault_info();
    assert_eq!(
        (info.balance, info.total_spent, info.spend_count),
        (0, 0, 0)
    );
}

#[test]
fn invalid_funding_requests_do_not_move_tokens() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(10);
    for amount in [0, -1] {
        assert_eq!(
            vault.try_deposit(&f.owner, &amount),
            Err(Ok(VaultError::InvalidAmount))
        );
        assert_eq!(
            vault.try_withdraw(&f.owner, &amount),
            Err(Ok(VaultError::InvalidAmount))
        );
    }
    assert_eq!(
        vault.try_withdraw(&f.vault, &1),
        Err(Ok(VaultError::InvalidRecipient))
    );
    assert_eq!(
        vault.try_withdraw(&f.owner, &11),
        Err(Ok(VaultError::InsufficientVaultBalance))
    );
    assert_eq!(vault.vault_info().balance, 10);
    assert_eq!(f.asset().balance(&f.owner), 0);
}

#[test]
fn registration_and_revocation_keep_policy_visible() {
    let f = Fixture::new();
    let vault = f.client();
    assert_eq!(vault.get_agent_policy(&f.agent), None);
    assert_eq!(
        vault.try_revoke_agent(&f.agent),
        Err(Ok(VaultError::AgentUnauthorized))
    );
    let recipients = vec![&f.env, f.merchant.clone()];
    f.register(recipients.clone());
    f.assert_auth(
        &f.owner,
        "register_agent",
        (&f.agent, 40i128, 60i128, 10u32, 0u32, &recipients),
    );
    f.assert_event(events::AgentRegistered {
        agent: f.agent.clone(),
        max_per_tx: 40,
        window_limit: 60,
        window_ledgers: 10,
        expires_at_ledger: 0,
    });
    let mut expected = AgentPolicyView {
        policy: AgentPolicy {
            active: true,
            max_per_tx: 40,
            window_limit: 60,
            window_ledgers: 10,
            window_start_ledger: 100,
            window_spent: 0,
            expires_at_ledger: 0,
            allowed_recipients: recipients,
            total_spent: 0,
            tx_count: 0,
        },
        effective_window_spent: 0,
        remaining_window_budget: 60,
        is_expired: false,
    };
    assert_eq!(f.policy(), expected);
    vault.revoke_agent(&f.agent);
    f.assert_auth(&f.owner, "revoke_agent", (&f.agent,));
    f.assert_event(events::AgentRevoked {
        agent: f.agent.clone(),
    });
    expected.policy.active = false;
    assert_eq!(f.policy(), expected);
}

#[test]
fn invalid_replacements_leave_the_previous_policy_intact() {
    let f = Fixture::new();
    let vault = f.client();
    let open = Vec::new(&f.env);
    f.register(open.clone());
    let original = f.policy();
    for (per_tx, limit, length, expiry) in [
        (0, 10, 1, 0),
        (-1, 10, 1, 0),
        (11, 10, 1, 0),
        (1, 10, 0, 0),
        (1, 10, 1, 99),
        (1, 10, 1, 100),
    ] {
        assert_eq!(
            vault.try_register_agent(&f.agent, &per_tx, &limit, &length, &expiry, &open),
            Err(Ok(VaultError::InvalidPolicy))
        );
    }
    assert_eq!(
        vault.try_register_agent(&f.vault, &1, &1, &1, &0, &open),
        Err(Ok(VaultError::InvalidPolicy))
    );
    assert_eq!(vault.get_agent_policy(&f.vault), None);
    assert_eq!(f.policy(), original);
}

#[test]
fn recipient_cap_is_inclusive() {
    let f = Fixture::new();
    let mut recipients = Vec::new(&f.env);
    for _ in 0..16 {
        recipients.push_back(Address::generate(&f.env));
    }
    f.register(recipients.clone());
    assert_eq!(f.policy().policy.allowed_recipients, recipients);
    recipients.push_back(f.merchant.clone());
    assert_eq!(
        f.client()
            .try_register_agent(&f.agent, &1, &1, &1, &0, &recipients),
        Err(Ok(VaultError::TooManyRecipients))
    );
    assert_eq!(f.policy().policy.allowed_recipients.len(), 16);
}

#[test]
fn spend_pays_an_allowed_merchant_and_returns_the_stored_receipt() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(100);
    f.register(vec![&f.env, f.owner.clone(), f.merchant.clone()]);
    let invoice = f.bytes(1);
    assert_eq!(vault.get_receipt(&invoice), None);
    let receipt = f.spend(40, 1);
    f.assert_auth(
        &f.agent,
        "spend",
        (&f.agent, &f.merchant, 40i128, &invoice, f.bytes(42)),
    );
    assert_eq!(
        receipt,
        SpendReceipt {
            agent: f.agent.clone(),
            recipient: f.merchant.clone(),
            amount: 40,
            ledger: 100,
            resource_hash: f.bytes(42),
        }
    );
    f.assert_event(events::Spend {
        invoice_id: invoice.clone(),
        receipt: receipt.clone(),
    });
    assert_eq!(vault.get_receipt(&invoice), Some(receipt));
    assert_eq!(f.asset().balance(&f.merchant), 40);
    let info = vault.vault_info();
    assert_eq!(
        (info.balance, info.total_spent, info.spend_count),
        (60, 40, 1)
    );
    let view = f.policy();
    assert_eq!((view.policy.total_spent, view.policy.tx_count), (40, 1));
    assert_eq!(
        (view.effective_window_spent, view.remaining_window_budget),
        (40, 20)
    );
}

#[test]
fn invoice_ids_are_global_but_agent_budgets_are_independent() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(100);
    let open = Vec::new(&f.env);
    f.register(open.clone());
    let other = Address::generate(&f.env);
    vault.register_agent(&other, &40, &40, &1, &0, &open);
    let original = f.spend(40, 1);
    f.reject(40, 1, VaultError::DuplicateInvoice);
    assert_eq!(
        vault.try_spend(&other, &f.owner, &5, &f.bytes(1), &f.bytes(77)),
        Err(Ok(VaultError::DuplicateInvoice))
    );
    assert_eq!(vault.get_receipt(&f.bytes(1)), Some(original));
    assert_eq!(vault.get_agent_policy(&other).unwrap().policy.tx_count, 0);
    vault.spend(&other, &f.owner, &40, &f.bytes(2), &f.bytes(77));
    assert_eq!(f.asset().balance(&f.owner), 40);
    assert_eq!(f.policy().remaining_window_budget, 20);
    assert_eq!(
        vault
            .get_agent_policy(&other)
            .unwrap()
            .remaining_window_budget,
        0
    );
    let info = vault.vault_info();
    assert_eq!(
        (info.balance, info.total_spent, info.spend_count),
        (20, 80, 2)
    );
}

#[test]
fn invalid_payments_leave_the_invoice_and_budget_available() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(30);
    f.reject(1, 1, VaultError::AgentUnauthorized);
    f.register(vec![&f.env, f.owner.clone()]);
    f.reject(1, 1, VaultError::RecipientNotAllowed);
    f.register(Vec::new(&f.env));
    let before = f.policy();
    for (amount, error) in [
        (0, VaultError::InvalidAmount),
        (-1, VaultError::InvalidAmount),
        (41, VaultError::ExceedsPerTxLimit),
        (31, VaultError::InsufficientVaultBalance),
    ] {
        f.reject(amount, 1, error);
    }
    assert_eq!(
        vault.try_spend(&f.agent, &f.vault, &1, &f.bytes(1), &f.bytes(42)),
        Err(Ok(VaultError::InvalidRecipient))
    );
    assert_eq!(f.policy(), before);
    assert_eq!(vault.vault_info().balance, 30);
    assert_eq!(f.asset().balance(&f.merchant), 0);
    f.spend(30, 1);
    assert_eq!(vault.vault_info().balance, 0);
    assert_eq!(f.asset().balance(&f.merchant), 30);
}

#[test]
fn window_resets_at_the_boundary_without_a_write_from_the_view() {
    let f = Fixture::new();
    f.fund(150);
    f.register(Vec::new(&f.env));
    f.spend(40, 1);
    f.env.ledger().set_sequence_number(109);
    f.reject(21, 2, VaultError::ExceedsWindowLimit);
    f.spend(20, 2);
    assert_eq!(f.policy().remaining_window_budget, 0);
    f.reject(1, 3, VaultError::ExceedsWindowLimit);

    f.env.ledger().set_sequence_number(110);
    let view = f.policy();
    assert_eq!(
        (view.policy.window_start_ledger, view.policy.window_spent),
        (100, 60)
    );
    assert_eq!(
        (view.effective_window_spent, view.remaining_window_budget),
        (0, 60)
    );
    f.reject(1, 1, VaultError::DuplicateInvoice);
    assert_eq!(f.spend(40, 3).ledger, 110);
    let policy = f.policy().policy;
    assert_eq!((policy.window_start_ledger, policy.window_spent), (110, 40));
    assert_eq!((policy.total_spent, policy.tx_count), (100, 3));

    f.env.ledger().set_sequence_number(143);
    f.spend(31, 4);
    assert_eq!(f.policy().policy.window_start_ledger, 143);
    assert_eq!(f.policy().remaining_window_budget, 29);
}

#[test]
fn very_long_windows_do_not_wrap() {
    let f = Fixture::new();
    f.fund(2);
    f.client()
        .register_agent(&f.agent, &1, &1, &u32::MAX, &0, &Vec::new(&f.env));
    f.spend(1, 1);
    f.env.ledger().set_sequence_number(101);
    f.reject(1, 2, VaultError::ExceedsWindowLimit);
    assert_eq!(f.policy().remaining_window_budget, 0);
}

#[test]
fn expiry_ledger_is_inclusive() {
    let f = Fixture::new();
    f.fund(20);
    f.client()
        .register_agent(&f.agent, &10, &20, &5, &101, &Vec::new(&f.env));
    f.env.ledger().set_sequence_number(101);
    assert!(!f.policy().is_expired);
    assert_eq!(f.spend(10, 1).ledger, 101);
    f.env.ledger().set_sequence_number(102);
    assert!(f.policy().is_expired);
    f.reject(10, 2, VaultError::PolicyExpired);
    assert_eq!(f.policy().remaining_window_budget, 10);
}

#[test]
fn unpausing_restores_only_the_remaining_budget() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(100);
    f.register(Vec::new(&f.env));
    f.spend(25, 1);
    vault.set_paused(&true);
    assert!(vault.vault_info().paused);
    f.reject(35, 2, VaultError::VaultPaused);
    vault.set_paused(&false);
    f.assert_event(events::PauseChanged { paused: false });
    assert!(!vault.vault_info().paused);
    f.reject(36, 2, VaultError::ExceedsWindowLimit);
    f.spend(35, 2);
    assert_eq!(f.asset().balance(&f.merchant), 60);
}

#[test]
fn re_registration_resets_the_window_but_preserves_audit_history() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(100);
    f.register(Vec::new(&f.env));
    let receipt = f.spend(40, 1);
    vault.revoke_agent(&f.agent);
    f.reject(1, 2, VaultError::AgentUnauthorized);
    let revoked = f.policy().policy;
    assert!(!revoked.active);
    assert_eq!((revoked.total_spent, revoked.tx_count), (40, 1));

    f.env.ledger().set_sequence_number(102);
    vault.register_agent(
        &f.agent,
        &5,
        &5,
        &1,
        &103,
        &vec![&f.env, f.merchant.clone()],
    );
    let view = f.policy();
    assert!(view.policy.active);
    assert_eq!(
        (view.policy.window_start_ledger, view.policy.window_spent),
        (102, 0)
    );
    assert_eq!(view.remaining_window_budget, 5);
    assert_eq!((view.policy.total_spent, view.policy.tx_count), (40, 1));
    f.reject(1, 1, VaultError::DuplicateInvoice);
    assert_eq!(vault.get_receipt(&f.bytes(1)), Some(receipt));
    f.spend(5, 2);
    f.register(Vec::new(&f.env));
    let updated = f.policy().policy;
    assert_eq!(
        (updated.window_spent, updated.total_spent, updated.tx_count),
        (0, 45, 2)
    );
    assert_eq!(vault.vault_info().total_spent, 45);
}

#[test]
fn missing_signatures_block_all_mutations_but_not_views() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(10);
    let open = Vec::new(&f.env);
    f.register(open.clone());
    f.asset().mint(&f.merchant, &1);
    let before = vault.vault_info();
    let policy = f.policy();
    f.env.set_auths(&[]);
    let denied = Err(Err(InvokeError::Abort));
    assert_eq!(vault.try_deposit(&f.merchant, &1), denied);
    assert_eq!(vault.try_withdraw(&f.merchant, &1), denied);
    assert!(vault.try_set_paused(&true).is_err());
    assert_eq!(
        vault.try_register_agent(&f.agent, &1, &1, &1, &0, &open),
        denied
    );
    assert_eq!(vault.try_revoke_agent(&f.agent), denied);
    assert_eq!(
        vault.try_spend(&f.agent, &f.merchant, &1, &f.bytes(1), &f.bytes(42)),
        Err(Err(InvokeError::Abort))
    );
    assert_eq!(vault.vault_info(), before);
    assert_eq!(f.policy(), policy);
    assert_eq!(vault.get_receipt(&f.bytes(1)), None);
}

#[test]
fn spend_authorization_binds_the_agent_invoice_and_resource() {
    let f = Fixture::new();
    f.fund(10);
    f.register(Vec::new(&f.env));
    let invoice = f.bytes(1);
    let resource = f.bytes(42);
    let invoke = MockAuthInvoke {
        contract: &f.vault,
        fn_name: "spend",
        args: (&f.agent, &f.merchant, 10i128, &invoice, &resource).into_val(&f.env),
        sub_invokes: &[],
    };
    let pay = |signer: &Address, id: &BytesN<32>, hash: &BytesN<32>| {
        f.client()
            .mock_auths(&[MockAuth {
                address: signer,
                invoke: &invoke,
            }])
            .try_spend(&f.agent, &f.merchant, &10, id, hash)
    };
    let denied = Err(Err(InvokeError::Abort));
    assert_eq!(pay(&f.owner, &invoice, &resource), denied);
    assert_eq!(pay(&f.agent, &f.bytes(2), &resource), denied);
    assert_eq!(pay(&f.agent, &invoice, &f.bytes(43)), denied);
    let receipt = pay(&f.agent, &invoice, &resource).unwrap().unwrap();
    assert_eq!(receipt.resource_hash, resource);
    assert_eq!(f.asset().balance(&f.merchant), 10);
}

#[test]
fn window_agent_and_vault_overflows_are_typed_and_atomic() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(i128::MAX);
    let open = Vec::new(&f.env);
    vault.register_agent(&f.agent, &i128::MAX, &i128::MAX, &1, &0, &open);
    f.spend(i128::MAX, 1);
    f.fund(1);
    f.reject(1, 2, VaultError::ArithmeticOverflow);
    f.env.ledger().set_sequence_number(101);
    assert_eq!(f.policy().effective_window_spent, 0);
    f.reject(1, 2, VaultError::ArithmeticOverflow);
    let other = Address::generate(&f.env);
    vault.register_agent(&other, &1, &1, &1, &0, &open);
    assert_eq!(
        vault.try_spend(&other, &f.owner, &1, &f.bytes(2), &f.bytes(42)),
        Err(Ok(VaultError::ArithmeticOverflow))
    );
    assert_eq!(vault.get_receipt(&f.bytes(2)), None);
    let info = vault.vault_info();
    assert_eq!(
        (info.balance, info.total_spent, info.spend_count),
        (1, i128::MAX, 1)
    );
    assert_eq!(
        vault
            .get_agent_policy(&other)
            .unwrap()
            .remaining_window_budget,
        1
    );
    assert_eq!(f.policy().policy.tx_count, 1);
}

#[test]
fn failed_sac_transfer_rolls_back_the_receipt_and_all_counters() {
    let f = Fixture::new();
    let vault = f.client();
    f.fund(10);
    f.register(Vec::new(&f.env));
    f.asset().mint(&f.merchant, &i128::MAX);
    let before = vault.vault_info();
    let policy = f.policy();
    let invoice = f.bytes(1);
    assert!(vault
        .try_spend(&f.agent, &f.merchant, &10, &invoice, &f.bytes(42))
        .is_err());
    assert!(f.env.events().all().events().is_empty());
    assert_eq!(vault.get_receipt(&invoice), None);
    assert_eq!(vault.vault_info(), before);
    assert_eq!(f.policy(), policy);
    assert_eq!(f.asset().balance(&f.merchant), i128::MAX);

    f.asset().transfer(&f.merchant, &f.owner, &10);
    let receipt = f.spend(10, 1);
    assert_eq!(vault.get_receipt(&invoice), Some(receipt));
    assert_eq!(f.asset().balance(&f.merchant), i128::MAX);
    assert_eq!(vault.vault_info().spend_count, 1);
}

#[test]
fn writes_extend_instance_and_persistent_entries_but_reads_do_not() {
    let f = Fixture::new();
    let ttl = f.env.storage().max_ttl();
    let instance_ttl = || {
        f.env
            .as_contract(&f.vault, || f.env.storage().instance().get_ttl())
    };
    let entry_ttl = |key| {
        f.env
            .as_contract(&f.vault, || f.env.storage().persistent().get_ttl(&key))
    };
    let policy_ttl = || entry_ttl(storage::Key::Agent(f.agent.clone()));
    let receipt_ttl = || entry_ttl(storage::Key::Receipt(f.bytes(1)));
    assert_eq!(instance_ttl(), ttl);
    f.fund(10);
    f.register(Vec::new(&f.env));
    assert_eq!(policy_ttl(), ttl);
    let receipt = f.spend(10, 1);
    assert_eq!(receipt_ttl(), ttl);

    let elapsed = ttl / 2 + 10;
    f.env.ledger().set_sequence_number(100 + elapsed);
    assert!(!f.policy().is_expired);
    assert_eq!(f.client().get_receipt(&f.bytes(1)), Some(receipt));
    let left = ttl - elapsed;
    assert_eq!(
        (instance_ttl(), policy_ttl(), receipt_ttl()),
        (left, left, left)
    );
    f.client().revoke_agent(&f.agent);
    assert_eq!(
        (instance_ttl(), policy_ttl(), receipt_ttl()),
        (ttl, ttl, left)
    );
}
