use soroban_sdk::contracterror;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    VaultPaused = 1,
    InvalidAmount = 2,
    InvalidPolicy = 3,
    InvalidRecipient = 4,
    AgentUnauthorized = 5,
    PolicyExpired = 6,
    RecipientNotAllowed = 7,
    ExceedsPerTxLimit = 8,
    ExceedsWindowLimit = 9,
    DuplicateInvoice = 10,
    InsufficientVaultBalance = 11,
    ArithmeticOverflow = 12,
    TooManyRecipients = 13,
}
