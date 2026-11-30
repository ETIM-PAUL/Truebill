// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The slice of BusinessRegistry that InvoiceAnchor depends on.
interface IBusinessRegistry {
    function isRegistered(address account) external view returns (bool);
    function mldsaKeyOf(address account) external view returns (bytes memory);
    function hasPendingPayoutChange(address account) external view returns (bool);
    function payoutOf(address account) external view returns (address);
}
